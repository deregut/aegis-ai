import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Select } from './ui';

interface Row { model: string; models?: string[]; enabled: boolean }

/** Every model enabled on a configured chat provider. */
export function useChatModels(): string[] {
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    api<Row[]>('/providers/chat')
      .then((l) => setModels([...new Set(l.filter((p) => p.enabled).flatMap((p) => (p.models?.length ? p.models : p.model ? [p.model] : [])))]))
      .catch(() => {});
  }, []);
  return models;
}

/** Model picker limited to configured models; '' means "use the default". */
export function ModelSelect(props: { value: string; onChange: (v: string) => void; defaultLabel?: string; style?: React.CSSProperties }) {
  const models = useChatModels();
  const v = props.value ?? '';
  return (
    <Select value={v} onChange={(e) => props.onChange(e.target.value)} style={props.style}>
      <option value="">{models.length ? props.defaultLabel ?? 'default model' : 'no chat model configured (Settings)'}</option>
      {models.map((m) => <option key={m} value={m}>{m}</option>)}
      {v && !models.includes(v) && <option value={v}>{v} (not configured)</option>}
    </Select>
  );
}
