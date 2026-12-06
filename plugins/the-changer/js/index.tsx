import React, { useState } from 'react'
import { Design } from '@valenced/discord/design'
import { Dispatcher } from '@valenced/discord/common/flux'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { Button, Modal, Text, TextInput, View } from 'react-native'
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
    <Modal transparent visible animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#0009' }}>
        <View style={{ padding: 18, borderRadius: 14, backgroundColor: '#242429', gap: 14 }}>
          <Text style={{ color: 'white', fontSize: 18, fontWeight: '600' }}>Edit Message</Text>
          <TextInput
            value={value}
            onChangeText={setValue}
            multiline
            autoFocus
            placeholder="Edit message"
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
  const PencilIcon = lookupGeneratedIconComponent('PencilIcon')

  return (
    <>
      <ActionSheetRow.Group>
        <ActionSheetRow
          label="Edit Message"
          icon={<ActionSheetRow.Icon IconComponent={PencilIcon} />}
          onPress={() => setEditing(true)}
        />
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
