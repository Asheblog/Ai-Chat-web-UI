'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useToast } from '@/components/ui/use-toast'
import * as secretVaultApi from '@/features/secret-vault/api'

interface QuickSecretPanelProps {
  onCreated: (secretId: number) => Promise<void> | void
}

export function QuickSecretPanel({ onCreated }: QuickSecretPanelProps) {
  const { toast } = useToast()
  const [label, setLabel] = useState('')
  const [value, setValue] = useState('')
  const [creating, setCreating] = useState(false)

  const handleCreate = async () => {
    if (!label || !value) {
      toast({ title: 'label 和 value 必填', variant: 'destructive' })
      return
    }
    setCreating(true)
    try {
      const res = await secretVaultApi.createSecret({
        scope: 'system',
        kind: 'mcp_credential',
        label,
        value,
      })
      toast({ title: '凭据已创建' })
      setLabel('')
      setValue('')
      if (res.data?.id != null) {
        await onCreated(res.data.id)
      }
    } catch (err: any) {
      toast({
        title: '创建凭据失败',
        description: err?.response?.data?.error || err.message,
        variant: 'destructive',
      })
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="rounded-md border p-3 space-y-3">
      <p className="text-xs font-medium text-muted-foreground">快速创建 MCP 凭据</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <Input placeholder="标签（如 My API Key）" value={label} onChange={(e) => setLabel(e.target.value)} />
        <Input type="password" placeholder="凭据值" value={value} onChange={(e) => setValue(e.target.value)} />
      </div>
      <Button size="sm" onClick={handleCreate} disabled={creating}>
        {creating ? '创建中...' : '创建并选择'}
      </Button>
    </div>
  )
}
