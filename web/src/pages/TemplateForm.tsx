import { useMemo, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { BUILT_INS, draftOf, placeholders, previewOf, toComponents, type Button, type Draft, type Mapping } from '../lib/templates';
import { SensitiveWarning, useApp, useData } from '../lib/ui';

const FORMATS: [Draft['header']['format'], string][] = [['NONE', 'No header'], ['TEXT', 'Text'], ['IMAGE', 'Image'], ['VIDEO', 'Video'], ['DOCUMENT', 'Document']];
const ACCEPT: Record<string, string> = { IMAGE: 'image/jpeg,image/png', VIDEO: 'video/mp4', DOCUMENT: 'application/pdf' };

type Source = 'name' | 'first_name' | 'phone' | 'email' | 'custom' | 'fixed';
const sourceOf = (m: Mapping | undefined): Source => (m?.value !== undefined ? 'fixed' : m?.field && BUILT_INS.some(([k]) => k === m.field) ? (m.field as Source) : m?.field !== undefined ? 'custom' : 'first_name');

/** Create a template, or (for one that is already with Meta) set what fills each placeholder. */
export function TemplateForm({ initial, channels, onClose, onSaved }: { initial?: any; channels: any[]; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp();
  // A template that Meta has seen can't change its wording here, only where its values come from.
  const locked = !!initial?.external_id;
  const [name, setName] = useState<string>(initial?.name ?? '');
  const [category, setCategory] = useState<string>(initial?.category ?? 'UTILITY');
  const [channelId, setChannelId] = useState<string>(initial?.channel_id ? String(initial.channel_id) : '');
  const [draft, setDraft] = useState<Draft>(() => (initial ? draftOf(initial.components?.length ? initial.components : [
    ...(initial.header ? [{ type: 'HEADER', format: 'TEXT', text: initial.header }] : []), { type: 'BODY', text: initial.body },
    ...(initial.footer ? [{ type: 'FOOTER', text: initial.footer }] : []),
    ...(initial.buttons?.length ? [{ type: 'BUTTONS', buttons: initial.buttons.map((text: string) => ({ type: 'QUICK_REPLY', text })) }] : []),
  ]) : { header: { format: 'NONE', text: '' }, body: '', footer: 'Reply STOP to unsubscribe', buttons: [] }));
  const [mapping, setMapping] = useState<Record<string, Mapping>>(() => {
    const m = initial?.mapping ?? {};
    if (Object.keys(m).length) return m;
    // Older templates list one field per numbered placeholder.
    return Object.fromEntries((initial?.variables ?? []).map((f: string, i: number) => [`body.${i + 1}`, { field: f }]));
  });
  const [sources, setSources] = useState<Record<string, Source>>({});
  const [headerMedia, setHeaderMedia] = useState<string>(initial?.header_media ?? '');
  const [headerMediaName, setHeaderMediaName] = useState<string>(initial?.header_media ?? '');
  const [busy, setBusy] = useState(false);
  const [rejected, setRejected] = useState('');
  const { data: contacts } = useData<any[]>(() => api.get('/contacts'));

  const components = useMemo(() => (locked && initial.components?.length ? initial.components : toComponents(draft)), [draft, locked, initial]);
  const slots = useMemo(() => placeholders(components), [components]);
  const preview = useMemo(() => previewOf(components, mapping), [components, mapping]);
  const customFields = useMemo(() => [...new Set((contacts ?? []).flatMap((c) => Object.keys(c.fields ?? {})))], [contacts]);
  const mappedFields = Object.values(mapping).map((m) => m.field ?? '').filter(Boolean);

  const setHeader = (patch: Partial<Draft['header']>) => setDraft((d) => ({ ...d, header: { ...d.header, ...patch } }));
  const setButton = (i: number, patch: Partial<Button>) => setDraft((d) => ({ ...d, buttons: d.buttons.map((b, j) => (j === i ? { ...b, ...patch } : b)) }));
  const patchMap = (place: string, patch: Mapping) => setMapping((m) => ({ ...m, [place]: { ...m[place], ...patch } }));
  const pick = (place: string, src: Source) => {
    setSources((s) => ({ ...s, [place]: src }));
    setMapping((m) => {
      const { sample, fallback } = m[place] ?? {};
      if (src === 'fixed') return { ...m, [place]: { value: m[place]?.value ?? '', sample } };
      return { ...m, [place]: { field: src === 'custom' ? '' : src, fallback, sample } };
    });
  };

  const chooseFile = async (file?: File) => {
    if (!file) return;
    try {
      const data = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = () => no(new Error('Could not read that file')); r.readAsDataURL(file); });
      const up = await api.post('/media', { name: file.name, mime: file.type, data });
      setHeaderMedia(up.mediaFile);
      setHeaderMediaName(file.name);
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const save = async (submit: boolean) => {
    setBusy(true);
    setRejected('');
    try {
      const keep = Object.fromEntries(slots.map((s) => [s.place, mapping[s.place]]).filter(([, v]) => v));
      const payload = locked
        ? { mapping: keep, header_media: headerMedia || null }
        : {
          name: name.toLowerCase().replace(/\W+/g, '_'), category, channel_id: channelId ? Number(channelId) : null, components, mapping: keep, header_media: headerMedia || null,
          header: draft.header.format === 'TEXT' ? draft.header.text : '', body: draft.body, footer: draft.footer, buttons: draft.buttons.filter((b) => b.text.trim()).map((b) => b.text), variables: [],
        };
      const saved = initial ? await api.patch(`/templates/${initial.id}`, payload) : await api.post('/templates', payload);
      const id = initial?.id ?? saved.id;
      if (submit) {
        try { await api.post(`/templates/${id}/submit`); } catch (err) {
          // Keep the form open with the reason. The draft is saved, so nothing typed is lost.
          setRejected((err as Error).message);
          onSaved();
          return;
        }
      }
      onSaved();
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally { setBusy(false); }
  };
  const onSubmit = (e: FormEvent) => { e.preventDefault(); void save(false); };

  return (
    <form className="form tpl-form" onSubmit={onSubmit}>
      <div className="tpl-cols">
        <div className="form">
          {!locked && <>
            <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required placeholder="spring_sale" /></label>
            <label>Category<select value={category} onChange={(e) => setCategory(e.target.value)}><option>MARKETING</option><option>UTILITY</option><option>AUTHENTICATION</option></select></label>
            <label>Channel<select value={channelId} onChange={(e) => setChannelId(e.target.value)}><option value="">Simulator (instant approval)</option>{channels.filter((c) => c.type === 'whatsapp_cloud').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label>Header<select value={draft.header.format} onChange={(e) => setHeader({ format: e.target.value as Draft['header']['format'] })}>{FORMATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
            {draft.header.format === 'TEXT' && <label>Header text<input value={draft.header.text} onChange={(e) => setHeader({ text: e.target.value })} maxLength={60} /></label>}
          </>}
          {preview.media && <label>Header {preview.media} (Meta needs a sample, and it is what customers get)
            <input type="file" accept={ACCEPT[preview.media.toUpperCase()]} onChange={(e) => void chooseFile(e.target.files?.[0])} />
            {headerMediaName && <span className="muted small">Using {headerMediaName}</span>}
          </label>}
          {!locked && <>
            <label>Body. Use {'{{1}}'} or a name like {'{{order_id}}'}<textarea rows={4} required value={draft.body} onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))} /></label>
            <label>Footer<input value={draft.footer} onChange={(e) => setDraft((d) => ({ ...d, footer: e.target.value }))} maxLength={60} /></label>
            <fieldset className="form"><legend>Buttons</legend>
              {draft.buttons.map((b, i) => (
                <div className="row" key={i}>
                  <select aria-label="Button type" value={b.type} onChange={(e) => setButton(i, { type: e.target.value as Button['type'] })} style={{ width: 120 }}><option value="QUICK_REPLY">Quick reply</option><option value="URL">Link</option><option value="PHONE_NUMBER">Call</option></select>
                  <input aria-label="Button text" className="grow" placeholder="Button text" value={b.text} maxLength={25} onChange={(e) => setButton(i, { text: e.target.value })} />
                  {b.type === 'URL' && <input aria-label="Link" className="grow" placeholder="https://shop.example/{{1}}" value={b.url ?? ''} onChange={(e) => setButton(i, { url: e.target.value })} />}
                  {b.type === 'PHONE_NUMBER' && <input aria-label="Phone" className="grow" placeholder="+15550100" value={b.phone_number ?? ''} onChange={(e) => setButton(i, { phone_number: e.target.value })} />}
                  <button type="button" className="btn small" aria-label="Remove button" onClick={() => setDraft((d) => ({ ...d, buttons: d.buttons.filter((_, j) => j !== i) }))}>✕</button>
                </div>
              ))}
              {draft.buttons.length < 10 && <button type="button" className="btn small" onClick={() => setDraft((d) => ({ ...d, buttons: [...d.buttons, { type: 'QUICK_REPLY', text: '' }] }))}>Add a button</button>}
            </fieldset>
          </>}
          {slots.length > 0 && (
            <fieldset className="form"><legend>What fills each placeholder</legend>
              <datalist id="tpl-fields">{customFields.map((f) => <option key={f} value={f} />)}</datalist>
              {slots.map((s) => {
                const m = mapping[s.place];
                const src = sources[s.place] ?? sourceOf(m);
                return (
                  <div className="map-row" key={s.place}>
                    <b>{s.label}</b> <span className="muted small">in the {s.where}</span>
                    <div className="row">
                      <select aria-label={`Source for ${s.label}`} value={src} onChange={(e) => pick(s.place, e.target.value as Source)}>
                        {BUILT_INS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                        <option value="custom">Another field…</option><option value="fixed">Fixed text</option>
                      </select>
                      {src === 'custom' && <input aria-label={`Field for ${s.label}`} list="tpl-fields" placeholder="field name" value={m?.field ?? ''} onChange={(e) => patchMap(s.place, { field: e.target.value })} />}
                      {src === 'fixed' && <input aria-label={`Text for ${s.label}`} placeholder="Text" value={m?.value ?? ''} onChange={(e) => patchMap(s.place, { value: e.target.value })} />}
                      {src !== 'fixed' && <input aria-label={`Fallback for ${s.label}`} placeholder="If empty, use…" value={m?.fallback ?? ''} onChange={(e) => patchMap(s.place, { fallback: e.target.value })} />}
                      <input aria-label={`Sample for ${s.label}`} placeholder="Example for Meta" value={m?.sample ?? ''} onChange={(e) => patchMap(s.place, { sample: e.target.value })} />
                    </div>
                  </div>
                );
              })}
              <p className="muted small">With no fallback, a customer missing that value is skipped instead of getting a blank.</p>
              <SensitiveWarning texts={[]} variables={mappedFields.join(',')} />
            </fieldset>
          )}
          {rejected && <p className="error" role="alert" data-testid="template-rejected">{rejected}</p>}
          <div className="row">
            <button className="btn" disabled={busy}>Save draft</button>
            {!locked && (!initial || initial.status === 'DRAFT') && <button type="button" className="btn primary" disabled={busy || !draft.body.trim() || !name.trim()} onClick={() => void save(true)}>Save and submit</button>}
          </div>
        </div>
        <aside className="tpl-preview" aria-label="Preview">
          <div className="phone-lite">
            <div className="bubble out">
              {preview.media && <div className="tpl-media">🖼 {preview.media}{headerMediaName ? `: ${headerMediaName}` : ''}</div>}
              {preview.header && <b>{preview.header}</b>}
              <div style={{ whiteSpace: 'pre-wrap' }}>{preview.body || <span className="muted">Your message appears here</span>}</div>
              {preview.footer && <div className="muted small">{preview.footer}</div>}
            </div>
            {preview.buttons.map((b, i) => <div key={i} className="tpl-btn">{b}</div>)}
          </div>
          <p className="muted small">Placeholders show your example values.</p>
        </aside>
      </div>
    </form>
  );
}
