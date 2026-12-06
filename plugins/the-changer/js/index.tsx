import React, { useState } from 'react'
import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { Dispatcher } from '@valenced/discord/common/flux'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { KeyboardAvoidingView, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native'
import type { PluginCleanupApi } from '@valenced/plugins/types'

type Message = {
  id: string
  channel_id: string
  content?: string
  author?: { id: string }
}
type Row = {
  type?: number
  changeType?: number
  message?: { id: string; content?: unknown[] }
}
type RowManager = { prototype: { generate(args: { message: Message }): Row } }
type SheetProps = { message: Message; channel: { id: string; guild_id?: string | null } }
type Sheet = React.FC<SheetProps>
type EditorSheetProps = { message: Message }

const replacements = new Map<string, string>()
const changed = new Set<string>()
const { ActionSheet, ActionSheetRow } = Design

function rerender(message: Message) {
  changed.add(message.id)
  Dispatcher.dispatch({
    type: 'MESSAGE_UPDATE',
    message: { id: message.id, channel_id: message.channel_id },
  })
}

function EditDialog({ message, onClose }: { message: Message; onClose: () => void }) {
  const [value, setValue] = useState(replacements.get(message.id) ?? message.content ?? '')
  const save = () => {
    if (value === (message.content ?? '')) replacements.delete(message.id)
    else replacements.set(message.id, value)
    onClose()
    rerender(message)
  }

  return (
    <Modal transparent visible animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        <Pressable
          onPress={onClose}
          style={{
            flex: 1,
            justifyContent: 'center',
            alignItems: 'center',
            paddingHorizontal: 16,
            backgroundColor: '#0008',
          }}
        >
          <Pressable
            onPress={() => {}}
            style={{
              width: '100%',
              maxWidth: 520,
              paddingTop: 18,
              paddingHorizontal: 16,
              paddingBottom: 20,
              borderRadius: 16,
              backgroundColor: '#313338',
              gap: 14,
            }}
          >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: '#f2f3f5', fontSize: 16, fontWeight: '700' }}>Edit Message</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close editor"
              onPress={onClose}
              hitSlop={12}
              style={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ color: '#b5bac1', fontSize: 27, lineHeight: 29 }}>×</Text>
            </Pressable>
          </View>

          <TextInput
            value={value}
            onChangeText={setValue}
            multiline
            autoFocus
            placeholder="Edit message"
            placeholderTextColor="#949ba4"
            selectionColor="#5865f2"
            style={{
              minHeight: 112,
              maxHeight: 160,
              color: '#dbdee1',
              fontSize: 16,
              lineHeight: 22,
              paddingHorizontal: 14,
              paddingVertical: 12,
              borderRadius: 8,
              backgroundColor: '#383a40',
              textAlignVertical: 'top',
            }}
          />

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 10 }}>
            <Pressable onPress={onClose} style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
              <Text style={{ color: '#dbdee1', fontSize: 14, fontWeight: '600' }}>Cancel</Text>
            </Pressable>
            <Pressable
              onPress={save}
              style={{ paddingHorizontal: 18, paddingVertical: 10, borderRadius: 5, backgroundColor: '#5865f2' }}
            >
              <Text style={{ color: '#ffffff', fontSize: 14, fontWeight: '700' }}>Save</Text>
            </Pressable>
          </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  )
}
function EditorSheet({ message }: EditorSheetProps) {
  return (
    <EditDialog
      message={message}
      onClose={() => ActionSheetActionCreators.hideActionSheet('the-changer-editor')}
    />
  )
}

function MessageActions({ message }: { message: Message }) {
  const PencilIcon = lookupGeneratedIconComponent('PencilIcon')

  return (
    <ActionSheetRow.Group>
      <ActionSheetRow
        label="Edit Message"
        icon={<ActionSheetRow.Icon IconComponent={PencilIcon} />}
        onPress={() => {
          ActionSheetActionCreators.openLazy(
            Promise.resolve({ default: EditorSheet }),
            'the-changer-editor',
            { message },
            'replaceTopSheet',
          )
        }}
      />
    </ActionSheetRow.Group>
  )
}

function patchMessageSheet(cleanup: PluginCleanupApi) {
  cleanup(getModules(withName<Sheet>('LongPressMessageActionSheet'), mod => {
    const module = mod as { default: Sheet }
    cleanup(instead(module, 'default', (args, original) => {
      const tree = Reflect.apply(original, undefined, args) as React.ReactElement<any>
      const [{ message }] = args
      const sheet = findActionSheet(tree)
      if (sheet) {
        const children = [sheet.props.children].flat().filter(Boolean)
        children.push(<MessageActions key={message.id} message={message} />)
        sheet.props.children = children
      }
      return tree
    }))
  }, { returnNamespace: true }))
}

function patchRows(cleanup: PluginCleanupApi) {
  cleanup(getModules(withName<RowManager>('RowManager'), ({ prototype }) => {
    cleanup(instead(prototype, 'generate', function (args, original) {
      const row = original.apply(this, args)
      if (row?.type !== 1 || !row.message) return row

      if (changed.delete(row.message.id)) row.changeType = 2

      const replacement = replacements.get(row.message.id)
      if (replacement !== undefined) {
        row.message.content = [{ type: 'text', content: replacement }]
      }
      return row
    }))
  }))
}

export default plugin({
  start({ cleanup }) {
    patchMessageSheet(cleanup)
    patchRows(cleanup)
  },
  stop() {
    replacements.clear()
    changed.clear()
  },
})

function findActionSheet(element: any): any {
  if (!element || typeof element !== 'object') return undefined
  if (Array.isArray(element)) {
    for (const child of element) {
      const found = findActionSheet(child)
      if (found) return found
    }
    return undefined
  }
  if (element.type === ActionSheet) return element
  return findActionSheet(element.props?.children)
}
