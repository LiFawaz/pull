import React, { useState } from 'react'
import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { Dispatcher } from '@valenced/discord/common/flux'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { Button, Modal, Text, TextInput, View } from 'react-native'
import type { PluginCleanupApi } from '@valenced/plugins/types'

type Message = {
  id: string
  channel_id: string
  content?: string
  author?: { id: string }
}
type Row = { type?: number; message?: { id: string; content?: unknown[] } }
type RowManager = { prototype: { generate(args: { message: Message }): Row } }
type SheetProps = { message: Message; channel: { id: string; guild_id?: string | null } }
type Sheet = React.FC<SheetProps>

const replacements = new Map<string, string>()
const { ActionSheetRow } = Design

function rerender(message: Message) {
  Dispatcher.dispatch({
    type: 'MESSAGE_UPDATE',
    message: { id: message.id, channel_id: message.channel_id },
  })
}

function EditDialog({ message, onClose }: { message: Message; onClose: () => void }) {
  const [value, setValue] = useState(replacements.get(message.id) ?? message.content ?? '')
  const save = () => {
    const next = value
    if (next === (message.content ?? '')) replacements.delete(message.id)
    else replacements.set(message.id, next)
    onClose()
    rerender(message)
  }
  return (
    <Modal transparent visible animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#0009' }}>
        <View style={{ padding: 18, borderRadius: 14, backgroundColor: '#242429', gap: 14 }}>
          <Text style={{ color: 'white', fontSize: 18, fontWeight: '600' }}>The Changer</Text>
          <TextInput
            value={value}
            onChangeText={setValue}
            multiline
            autoFocus
            placeholder="Edit message text"
            placeholderTextColor="#999"
            style={{ minHeight: 110, color: 'white', padding: 12, borderRadius: 8, backgroundColor: '#38383f', textAlignVertical: 'top' }}
          />
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 12 }}>
            <Button title="Cancel" onPress={onClose} />
            <Button title="Save" onPress={save} />
          </View>
        </View>
      </View>
    </Modal>
  )
}

function MessageActions({ message }: { message: Message }) {
  const [editing, setEditing] = useState(false)
  return (
    <>
      <ActionSheetRow.Group>
        <ActionSheetRow label="The Changer" onPress={() => {
          ActionSheetActionCreators.hideActionSheet()
          setEditing(true)
        }} />
      </ActionSheetRow.Group>
      {editing && <EditDialog message={message} onClose={() => setEditing(false)} />}
    </>
  )
}

function patchMessageSheet(cleanup: PluginCleanupApi) {
  cleanup(getModules(withName<Sheet>('LongPressMessageActionSheet'), mod => {
    const module = mod as { default: Sheet }
    cleanup(instead(module, 'default', (args, original) => {
      const tree = Reflect.apply(original, undefined, args) as React.ReactElement<any>
      const [{ message }] = args
      const children = (tree?.props?.children ?? []) as React.ReactNode[]
      const next = [...(Array.isArray(children) ? children : [children]), <MessageActions key={message.id} message={message} />]
      if (tree?.props) tree.props.children = next
      return tree
    }))
  }, { returnNamespace: true }))
}

function patchRows(cleanup: PluginCleanupApi) {
  cleanup(getModules(withName<RowManager>('RowManager'), ({ prototype }) => {
    cleanup(instead(prototype, 'generate', function (args, original) {
      const row = original.apply(this, args)
      if (row?.type !== 1 || !row.message) return row
      const replacement = replacements.get(row.message.id)
      if (replacement === undefined) return row
      row.message.content = [{ type: 'text', content: replacement }]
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
  },
})
