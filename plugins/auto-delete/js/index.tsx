import React from 'react'
import { ToastActionCreators } from '@valenced/discord/actions'
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { getStore, onAnyFluxEventDispatched } from '@valenced/discord/flux'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'

interface AutoDeleteSettings {
    channelId: string
    delayMs: number
    enabled: boolean
    status: string
    deletedCount: number
}

const DEFAULT_SETTINGS: AutoDeleteSettings = {
    channelId: '',
    delayMs: 100,
    enabled: false,
    status: 'Auto Delete is paused.',
    deletedCount: 0,
}

const MIN_DELAY_MS = 100
const MAX_DELAY_MS = 10_000
const CHANNEL_ID_PATTERN = /^\d{15,22}$/

type PendingMessage = {
    channelId: string
    messageId: string
    authorId: string
}

function validChannelId(value: unknown): value is string {
    return typeof value === 'string' && CHANNEL_ID_PATTERN.test(value.trim())
}

function normalizeDelay(value: unknown): number {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return DEFAULT_SETTINGS.delayMs
    return Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, Math.round(parsed)))
}

function getResponseBody(value: any): any {
    const candidate = value?.body ?? value?.data ?? value?.response?.body ?? value?.response?.data
    if (candidate && typeof candidate === 'object') return candidate
    if (typeof candidate === 'string') {
        try { return JSON.parse(candidate) } catch { return null }
    }
    return null
}

function getStatus(value: any): number {
    return Number(value?.status ?? value?.statusCode ?? value?.response?.status ?? 0)
}

function getRetryAfterMs(value: any): number {
    const headers = value?.headers ?? value?.response?.headers
    let headerValue: any = null
    try {
        headerValue = headers?.get?.('retry-after') ?? headers?.['retry-after'] ?? headers?.['Retry-After']
    } catch {
        headerValue = null
    }

    const headerSeconds = Number(headerValue)
    if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
        return Math.max(MIN_DELAY_MS, Math.ceil(headerSeconds * 1000))
    }

    const body = getResponseBody(value)
    const bodySeconds = Number(body?.retry_after)
    if (Number.isFinite(bodySeconds) && bodySeconds > 0) {
        return Math.max(MIN_DELAY_MS, Math.ceil(bodySeconds * 1000))
    }

    return 5_000
}

function errorMessage(error: any): string {
    const body = getResponseBody(error)
    return String(
        body?.message ??
        error?.message ??
        error?.response?.statusText ??
        'Unknown Discord HTTP error',
    )
}

export default plugin<{ jsonStorage: AutoDeleteSettings }>({
    jsonStorage: {
        load: true,
        default: DEFAULT_SETTINGS,
    },

    start(api) {
        const { cleanup, jsonStorage, logger } = api
        let stopped = false
        let userStore: any = null
        let http: any = null
        let queueTimer: ReturnType<typeof setTimeout> | null = null
        let processing = false
        let generation = 0
        let notBefore = 0
        let lastStatus = ''
        const queue: PendingMessage[] = []
        const queuedKeys = new Set<string>()
        const commandUnsubscribers: Array<() => void> = []

        function currentSettings(): AutoDeleteSettings {
            return {
                ...DEFAULT_SETTINGS,
                ...(jsonStorage.cache ?? {}),
                delayMs: normalizeDelay(jsonStorage.cache?.delayMs),
                channelId: String(jsonStorage.cache?.channelId ?? '').trim(),
            }
        }

        function currentUserId(): string | null {
            try {
                const id = userStore?.getCurrentUser?.()?.id
                return id == null ? null : String(id)
            } catch {
                return null
            }
        }

        async function setStatus(message: string) {
            if (message === lastStatus) return
            lastStatus = message
            try {
                await jsonStorage.set({ status: message })
            } catch (error) {
                logger?.error?.('[Auto Delete] Could not save status', error)
            }
        }

        function commandToast(
            message: string,
            variant: 'default' | 'success' | 'critical' = 'default',
        ) {
            try {
                ToastActionCreators.open('AUTO_DELETE_COMMAND', {
                    text: '[Auto Delete] ' + message,
                    variant,
                })
            } catch (error) {
                logger?.error?.('[Auto Delete] Could not show command feedback', error)
            }
        }

        function clearQueue() {
            generation++
            notBefore = 0
            queue.length = 0
            queuedKeys.clear()
            if (queueTimer) clearTimeout(queueTimer)
            queueTimer = null
        }

        function scheduleQueue(delayMs = 0) {
            if (stopped || processing || queueTimer || !queue.length) return
            const waitMs = Math.max(0, delayMs, notBefore - Date.now())
            queueTimer = setTimeout(() => {
                queueTimer = null
                void processQueue()
            }, waitMs)
        }

        function enqueue(message: PendingMessage) {
            const key = message.channelId + ':' + message.messageId
            if (queuedKeys.has(key)) return
            queuedKeys.add(key)
            queue.push(message)
            scheduleQueue(0)
        }

        function getDeleteMethod(): ((options: any) => Promise<any>) | null {
            const method = http?.delete ?? http?.del
            return typeof method === 'function' ? method.bind(http) : null
        }

        async function processQueue() {
            if (stopped || processing || !queue.length) return

            const settings = currentSettings()
            if (!settings.enabled) {
                clearQueue()
                await setStatus('Auto Delete is paused. Pending messages were cleared.')
                return
            }

            const item = queue[0]
            const ownId = currentUserId()
            if (!ownId || item.authorId !== ownId) {
                queue.shift()
                queuedKeys.delete(item.channelId + ':' + item.messageId)
                scheduleQueue(settings.delayMs)
                return
            }

            if (item.channelId !== settings.channelId) {
                queue.shift()
                queuedKeys.delete(item.channelId + ':' + item.messageId)
                scheduleQueue(0)
                return
            }

            const deleteMethod = getDeleteMethod()
            if (!deleteMethod) {
                await setStatus('Waiting for Discord HTTP delete support to load.')
                scheduleQueue(2_000)
                return
            }

            processing = true
            const requestGeneration = generation
            try {
                const response = await deleteMethod({
                    url: '/channels/' + item.channelId + '/messages/' + item.messageId,
                })
                const status = getStatus(response)

                if (requestGeneration !== generation) return

                if (status === 429) {
                    const waitMs = getRetryAfterMs(response)
                    notBefore = Date.now() + waitMs + 100
                    await setStatus('Discord rate-limited a delete. Waiting ' + waitMs + ' ms before retrying.')
                    return
                }

                if (response?.ok === false || status >= 400) {
                    if (status !== 404) {
                        const requestError: any = new Error('HTTP ' + status + ': ' + errorMessage(response))
                        requestError.status = status
                        throw requestError
                    }
                }

                queue.shift()
                queuedKeys.delete(item.channelId + ':' + item.messageId)

                const deletedCount = Number(currentSettings().deletedCount ?? 0) + (status === 404 ? 0 : 1)
                await jsonStorage.set({
                    deletedCount,
                    status: status === 404
                        ? 'A queued message was already gone. Continuing.'
                        : 'Auto Delete is active. Deleted ' + deletedCount + ' of your messages.',
                })
                lastStatus = status === 404
                    ? 'A queued message was already gone. Continuing.'
                    : 'Auto Delete is active. Deleted ' + deletedCount + ' of your messages.'
            } catch (error: any) {
                if (requestGeneration !== generation) return

                const status = getStatus(error)
                if (status === 429) {
                    const waitMs = getRetryAfterMs(error)
                    notBefore = Date.now() + waitMs + 100
                    await setStatus('Discord rate-limited a delete. Waiting ' + waitMs + ' ms before retrying.')
                    return
                }

                queue.shift()
                queuedKeys.delete(item.channelId + ':' + item.messageId)
                logger?.warn?.('[Auto Delete] Could not delete an owned message', {
                    channelId: item.channelId,
                    messageId: item.messageId,
                    status,
                    error: errorMessage(error),
                    errorObject: error,
                })
                await setStatus('One message could not be deleted (' + (status || 'network error') + '). Continuing with the queue.')
            } finally {
                processing = false
                if (queue.length) {
                    scheduleQueue(currentSettings().delayMs)
                }
            }
        }

        async function enableForChannel(channelId: string) {
            clearQueue()
            lastStatus = ''
            await jsonStorage.set({
                channelId,
                enabled: true,
                status: 'Auto Delete is active in channel ' + channelId + '.',
            })
            commandToast('Enabled for channel ' + channelId + '.', 'success')
        }

        async function disableAutoDelete() {
            clearQueue()
            await jsonStorage.set({
                enabled: false,
                status: 'Auto Delete is paused. Pending messages were cleared.',
            })
            lastStatus = 'Auto Delete is paused. Pending messages were cleared.'
            commandToast('Auto Delete is now off. No queued messages will be processed.', 'success')
        }

        const commandRegistry = (api as any).commands?.commands
        if (typeof commandRegistry?.registerCommand === 'function') {
            try {
                commandUnsubscribers.push(commandRegistry.registerCommand({
                    name: 'delete',
                    displayName: 'delete',
                    description: 'Automatically delete your own new messages in one channel',
                    displayDescription: 'Enable Auto Delete for your own messages in the selected channel',
                    applicationId: '-1',
                    inputType: 1,
                    type: 1,
                    shouldHide: () => false,
                    options: [{
                        name: 'channel_id',
                        displayName: 'channel_id',
                        description: 'The channel ID to watch',
                        displayDescription: 'Only your own new messages in this channel will be deleted',
                        type: 3,
                        required: true,
                    }],
                    execute: async (args: any[]) => {
                        const raw = args?.find((arg: any) => arg?.name === 'channel_id')?.value
                        const channelId = String(raw ?? '').trim()
                        if (!validChannelId(channelId)) {
                            commandToast('Enter a valid numeric Discord channel ID.', 'critical')
                            return
                        }
                        await enableForChannel(channelId)
                    },
                }))

                const disableCommand = {
                    name: 'disabledelete',
                    displayName: 'disabledelete',
                    description: 'Stop Auto Delete and clear its pending queue',
                    displayDescription: 'Pause Auto Delete without removing your saved settings',
                    applicationId: '-1',
                    inputType: 1,
                    type: 1,
                    shouldHide: () => false,
                    execute: async () => disableAutoDelete(),
                }
                commandUnsubscribers.push(commandRegistry.registerCommand(disableCommand))
                commandUnsubscribers.push(commandRegistry.registerCommand({
                    ...disableCommand,
                    name: 'ddelete',
                    displayName: 'ddelete',
                }))
            } catch (error) {
                logger?.error?.('[Auto Delete] Could not register slash commands', error)
                logger?.warn?.("[Auto Delete] Slash commands are unavailable. Check that Coco's Command Lib is installed.")
            }
        } else {
            // Avoid storage writes while the plugin is being enabled.
            logger?.warn?.("[Auto Delete] Slash commands are unavailable. Check that Coco's Command Lib is installed.")
        }

        const unsubscribeUserStore = getStore('UserStore', (store: any) => {
            userStore = store
            scheduleQueue(0)
        })

        const unsubscribeHttpModule = getModules(
            withProps('HTTP', 'get', 'patch'),
            (module: any) => {
                const candidate = module?.HTTP
                if (candidate && (
                    typeof candidate.delete === 'function' ||
                    typeof candidate.del === 'function'
                )) {
                    http = candidate
                    logger?.log?.('[Auto Delete] Discord HTTP delete method is ready.')
                    scheduleQueue(0)
                } else {
                    logger?.warn?.('[Auto Delete] Found HTTP module without delete/del method.')
                }
            },
        )

        const unsubscribeFlux = onAnyFluxEventDispatched((payload: any) => {
            try {
                if (stopped || payload?.type !== 'MESSAGE_CREATE') return payload

                const message = payload?.message ?? payload?.data?.message
                if (!message) return payload

                const authorId = String(
                    message?.author?.id ??
                    message?.authorId ??
                    message?.author_id ??
                    '',
                )
                const ownId = currentUserId()
                if (!ownId || authorId !== ownId) return payload

                const channelId = String(
                    payload?.channelId ??
                    payload?.channel_id ??
                    message?.channel_id ??
                    message?.channelId ??
                    '',
                )
                const messageId = String(message?.id ?? '')
                const settings = currentSettings()

                if (!settings.enabled || !validChannelId(settings.channelId)) return payload
                if (channelId !== settings.channelId) return payload
                if (!/^\d{15,22}$/.test(messageId)) return payload

                enqueue({ channelId, messageId, authorId })
            } catch (error) {
                logger?.warn?.('[Auto Delete] Could not process a Discord message event', error)
            }

            // Match the event-listener contract used by the working Pull plugin.
            return payload
        })

        logger?.log?.('[Auto Delete] Started. Waiting for Discord events.')

        cleanup(
            unsubscribeUserStore,
            unsubscribeHttpModule,
            unsubscribeFlux,
            ...commandUnsubscribers,
            () => {
                stopped = true
                clearQueue()
                userStore = null
                http = null
            },
        )
    },

    SettingsComponent({ api }) {
        const [settings, setSettings] = React.useState<AutoDeleteSettings>(() => ({
            ...DEFAULT_SETTINGS,
            ...(api.jsonStorage.cache ?? {}),
        }))
        const [channelDraft, setChannelDraft] = React.useState(String(settings.channelId ?? ''))
        const [delayDraft, setDelayDraft] = React.useState(String(settings.delayMs ?? 100))
        const [validationError, setValidationError] = React.useState('')

        // Keep input drafts local. Syncing storage updates back into state here
        // can cause repeated React updates in Valenced's settings navigation.
        const textColor = '#F2F3F5'
        const muted = '#B5BAC1'
        const buttonStyle = {
            paddingVertical: 12,
            paddingHorizontal: 16,
            borderRadius: 10,
            alignItems: 'center' as const,
            marginTop: 8,
        }
        const buttonText = { color: '#FFFFFF', fontSize: 15, fontWeight: '700' as const }

        const parsedChannelId = channelDraft.trim()
        const parsedDelay = Number(delayDraft)
        const validate = () => {
            if (!validChannelId(parsedChannelId)) {
                setValidationError('Enter a valid numeric channel ID.')
                return null
            }
            if (!Number.isInteger(parsedDelay) || parsedDelay < MIN_DELAY_MS || parsedDelay > MAX_DELAY_MS) {
                setValidationError('Delay must be a whole number from 100 to 10000 milliseconds.')
                return null
            }
            setValidationError('')
            return { channelId: parsedChannelId, delayMs: parsedDelay }
        }

        const saveSettings = async (enable: boolean) => {
            const value = validate()
            if (!value) return
            const updatedSettings: AutoDeleteSettings = {
                ...settings,
                ...value,
                ...(enable ? { enabled: true } : {}),
                status: enable
                    ? 'Auto Delete is active in channel ' + value.channelId + '.'
                    : 'Settings saved. Auto Delete is ' + (settings.enabled ? 'still active.' : 'paused.'),
            }
            await api.jsonStorage.set({
                ...value,
                ...(enable ? { enabled: true } : {}),
                status: updatedSettings.status,
            })
            setSettings(updatedSettings)
        }

        const pause = async () => {
            const updatedSettings: AutoDeleteSettings = {
                ...settings,
                enabled: false,
                status: 'Auto Delete is paused. Pending messages will not be processed.',
            }
            await api.jsonStorage.set({
                enabled: false,
                status: updatedSettings.status,
            })
            setSettings(updatedSettings)
        }

        return (
            <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
                <View style={{ gap: 9 }}>
                    <Text style={{ color: textColor, fontSize: 22, fontWeight: '800' }}>Auto Delete</Text>
                    <Text style={{ color: muted, fontSize: 13, lineHeight: 19 }}>
                        Automatically deletes only messages sent by your own Discord account in the selected channel.
                        It does not scan old messages or delete anyone else&apos;s messages.
                    </Text>

                    <Text style={{ color: textColor, fontSize: 16, fontWeight: '700', marginTop: 10 }}>Channel ID</Text>
                    <TextInput
                        value={channelDraft}
                        onChangeText={value => { setChannelDraft(value); setValidationError('') }}
                        placeholder="123456789012345678"
                        placeholderTextColor="#72767D"
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="numeric"
                        style={{
                            minHeight: 48,
                            padding: 13,
                            borderRadius: 10,
                            color: textColor,
                            backgroundColor: 'rgba(128,128,128,0.16)',
                            borderWidth: 1,
                            borderColor: 'rgba(255,255,255,0.12)',
                            fontSize: 15,
                        }}
                    />

                    <Text style={{ color: textColor, fontSize: 16, fontWeight: '700', marginTop: 8 }}>Delete delay (milliseconds)</Text>
                    <Text style={{ color: muted, fontSize: 12 }}>
                        Minimum 100 ms. Discord may still force a longer wait when its rate limit is reached.
                    </Text>
                    <TextInput
                        value={delayDraft}
                        onChangeText={value => { setDelayDraft(value); setValidationError('') }}
                        placeholder="100"
                        placeholderTextColor="#72767D"
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="numeric"
                        style={{
                            minHeight: 48,
                            padding: 13,
                            borderRadius: 10,
                            color: textColor,
                            backgroundColor: 'rgba(128,128,128,0.16)',
                            borderWidth: 1,
                            borderColor: 'rgba(255,255,255,0.12)',
                            fontSize: 15,
                        }}
                    />

                    {!!validationError && <Text style={{ color: '#ED4245', fontSize: 13 }}>{validationError}</Text>}

                    <Pressable
                        onPress={() => void saveSettings(false)}
                        style={{ ...buttonStyle, backgroundColor: '#4E5058' }}
                    >
                        <Text style={buttonText}>Save Settings</Text>
                    </Pressable>
                    <Pressable
                        onPress={() => void saveSettings(true)}
                        style={{ ...buttonStyle, backgroundColor: '#5865F2' }}
                    >
                        <Text style={buttonText}>Enable Auto Delete</Text>
                    </Pressable>
                    <Pressable
                        onPress={() => void pause()}
                        style={{ ...buttonStyle, backgroundColor: '#4E5058' }}
                    >
                        <Text style={buttonText}>Disable Auto Delete</Text>
                    </Pressable>

                    <View style={{
                        marginTop: 18,
                        padding: 14,
                        borderRadius: 12,
                        backgroundColor: 'rgba(128,128,128,0.13)',
                        borderWidth: 1,
                        borderColor: 'rgba(255,255,255,0.10)',
                        gap: 7,
                    }}>
                        <Text style={{ color: textColor, fontSize: 16, fontWeight: '800' }}>Status</Text>
                        <Text style={{ color: settings.enabled ? '#57F287' : muted, fontSize: 13, fontWeight: '800' }}>
                            {settings.enabled ? 'ENABLED' : 'DISABLED'}
                        </Text>
                        <Text style={{ color: muted, fontSize: 13, lineHeight: 19 }}>
                            {String(settings.status ?? 'Auto Delete is paused.')}
                        </Text>
                        <Text style={{ color: textColor, fontSize: 13, marginTop: 5 }}>
                            Channel: {String(settings.channelId || 'Not set')}
                        </Text>
                        <Text style={{ color: textColor, fontSize: 13 }}>
                            Deleted messages: {String(settings.deletedCount ?? 0)}
                        </Text>
                    </View>

                    <Text style={{ color: muted, fontSize: 12, lineHeight: 18, marginTop: 8 }}>
                        Commands: /delete channel_id, /disabledelete, and /ddelete. Disabling clears the queued messages.
                    </Text>
                </View>
            </ScrollView>
        )
    },
})
