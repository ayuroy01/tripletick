import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { useApp, useData } from '../lib/ui';

const ICON: Record<string, string> = { ok: '✅', warn: '⚠️', fail: '❌', unknown: '❔' };
const token = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function Checks({ checks, onFix }: { checks: any[]; onFix?: (c: any) => void }) {
  return (
    <ul className="health" aria-label="Connection checks">
      {checks.map((c) => (
        <li key={c.id} className={`health-${c.state}`} data-testid={`check-${c.id}`}>
          <span aria-hidden>{ICON[c.state]}</span>
          <div><b>{c.title}</b>{c.fix && <p className="muted small">{c.fix}</p>}{c.action && onFix && <button className="btn small" onClick={() => onFix(c)}>Subscribe now</button>}</div>
        </li>
      ))}
    </ul>
  );
}

function Copy({ text, label }: { text: string; label: string }) {
  const { toast } = useApp();
  return (
    <div className="copy-row">
      <code aria-label={label}>{text}</code>
      <button type="button" className="btn small" onClick={() => { void navigator.clipboard.writeText(text); toast('Copied'); }}>Copy</button>
    </div>
  );
}

/** Connect a number, or pick up where an earlier attempt stopped. Every step says what the value is and where Meta shows it. */
export function ChannelSetup({ channelId, onClose, onChanged }: { channelId?: number; onClose: () => void; onChanged: () => void }) {
  const { toast } = useApp();
  const [id, setId] = useState<number | undefined>(channelId);
  const [verify, setVerify] = useState('');
  const [checked, setChecked] = useState<any[]>();
  const [busy, setBusy] = useState(false);
  const { data: channels, refresh: refreshChannels } = useData<any[]>(() => api.get('/channels'));
  const { data: templates, refresh: refreshTemplates } = useData<any[]>(() => api.get('/templates'));
  const { data: health, refresh: refreshHealth } = useData<any>(() => (id ? api.get(`/channels/${id}/health`) : Promise.resolve(null)), [id]);
  const channel = channels?.find((c) => c.id === id);
  const webhookUrl = `${location.origin}/webhooks/whatsapp`;

  // Meta's one-time handshake lands in the database, so a cheap local read is enough to wait for it.
  const waiting = !!id && channel && !channel.last_webhook_at;
  const ref = useRef({ refreshChannels, refreshHealth });
  ref.current = { refreshChannels, refreshHealth };
  useEffect(() => {
    if (!id) return;
    const t = setInterval(() => { ref.current.refreshChannels(); if (!waiting) ref.current.refreshHealth(); }, 5000);
    return () => clearInterval(t);
  }, [id, waiting]);

  const checkOf = (name: string) => health?.checks?.find((c: any) => c.id === name);
  const steps = useMemo(() => [
    { key: 'details', title: 'Your Meta details', done: !!id },
    { key: 'webhook', title: 'Tell Meta where to send messages', done: !!channel?.last_webhook_at },
    { key: 'subscribe', title: 'Subscribe the app', done: checkOf('subscription')?.state === 'ok' },
    { key: 'templates', title: 'Bring in your templates', done: !!templates?.some((t) => t.channel_id === id) },
    { key: 'test', title: 'Send a test message', done: false },
    { key: 'health', title: 'Check everything', done: false },
  ], [id, channel, health, templates]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = steps.find((s) => !s.done)?.key ?? 'health';
  const [open, setOpen] = useState<string>();
  const shown = open ?? current;

  const check = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const config = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      const r = await api.post('/channels/check', { config });
      setChecked(r.checks);
      if (r.checks.some((c: any) => c.state === 'fail')) return;
      const v = token();
      const { name, phone, ...rest } = config;
      const made = await api.post('/channels', { type: 'whatsapp_cloud', name, phone, config: { ...rest, verifyToken: v } });
      setVerify(v);
      setId(made.id);
      onChanged();
      setOpen('webhook');
    } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  const newVerify = async () => {
    const v = token();
    await api.patch(`/channels/${id}`, { config: { verifyToken: v } });
    setVerify(v);
  };
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast(done); refreshHealth(); refreshChannels(); refreshTemplates(); onChanged(); } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  const Step = ({ k, children }: { k: string; children: React.ReactNode }) => {
    const s = steps.find((x) => x.key === k)!;
    return (
      <section className={`step ${s.done ? 'done' : ''}`} data-testid={`step-${k}`}>
        <button type="button" className="step-head" aria-expanded={shown === k} onClick={() => setOpen(shown === k ? '' : k)}>{s.done ? '✅' : shown === k ? '👉' : '○'} {s.title}</button>
        {shown === k && <div className="step-body form">{children}</div>}
      </section>
    );
  };

  return (
    <div className="wizard">
      <Step k="details">
        {id ? <p>Connected as <b>{channel?.name}</b>. You can change the token later in Settings.</p> : (
          <form className="form" onSubmit={check}>
            <p className="muted small">Everything here comes from your Meta developer app, in <b>developers.facebook.com → My Apps → your app → WhatsApp → API Setup</b>. We check it with Meta before saving anything.</p>
            <label>A name for this number<input name="name" required placeholder="Main shop" /></label>
            <label>The number customers see<input name="phone" required placeholder="+15550100" /></label>
            <label>Phone number ID<span className="muted small"> API Setup, under the number you picked. A long number, not the phone number itself.</span><input name="phoneNumberId" required inputMode="numeric" /></label>
            <label>WhatsApp Business Account ID<span className="muted small"> API Setup, just below the phone number ID.</span><input name="wabaId" required inputMode="numeric" /></label>
            <label>Access token<span className="muted small"> Business Settings → System users → Generate token. Tick whatsapp_business_messaging and whatsapp_business_management. A temporary token from API Setup works for a day.</span><input name="accessToken" type="password" required autoComplete="off" /></label>
            <label>App secret<span className="muted small"> App settings → Basic → App secret. Used to prove messages really came from Meta.</span><input name="appSecret" type="password" required autoComplete="off" /></label>
            <label>Meta app ID (optional)<span className="muted small"> App settings → Basic. Needed only for templates with a picture, video or document header, and for the exact permission check.</span><input name="appId" inputMode="numeric" /></label>
            {checked && <Checks checks={checked} />}
            <button className="btn primary" disabled={busy}>{busy ? 'Checking with Meta…' : 'Check and save'}</button>
          </form>
        )}
      </Step>

      {id && <>
        <Step k="webhook">
          <p className="muted small">In your Meta app: <b>WhatsApp → Configuration → Webhook → Edit</b>. Paste these two values, press Verify and save, then switch on the <b>messages</b> field.</p>
          {checkOf('public_url')?.state === 'fail' && <p className="error" role="alert">{checkOf('public_url').title}. {checkOf('public_url').fix}</p>}
          <label>Callback URL<Copy text={webhookUrl} label="Callback URL" /></label>
          <label>Verify token
            {verify ? <Copy text={verify} label="Verify token" /> : <span className="muted small">Hidden for safety. Make a new one, then paste it into Meta.</span>}
          </label>
          {!verify && <button type="button" className="btn small" onClick={() => void newVerify()}>Make a new verify token</button>}
          <p aria-live="polite" data-testid="webhook-wait">{channel?.last_webhook_at ? '✅ Meta reached this server.' : '⏳ Waiting for Meta to verify the address…'}</p>
        </Step>
        <Step k="subscribe">
          <p className="muted small">This lets Meta send this account's messages to your app.</p>
          {checkOf('subscription') && <Checks checks={[checkOf('subscription')]} />}
          <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.post(`/channels/${id}/subscribe`), 'Subscribed')}>Subscribe the app</button>
        </Step>
        <Step k="templates">
          <p className="muted small">Templates are the only way to message someone who has not written in the last 24 hours. Yours live in Meta's WhatsApp Manager.</p>
          <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => { const r = await api.post(`/channels/${id}/sync-templates`); toast(`Brought in ${r.synced} templates`); }, 'Done')}>Sync templates</button>
        </Step>
        <Step k="test">
          <p>From your own phone, send any message to <b>{channel?.phone}</b>. When it arrives you can reply to it from here.</p>
          {health?.testChat
            ? <button type="button" className="btn primary" disabled={busy} onClick={() => void act(() => api.post(`/conversations/${health.testChat}/messages`, { body: 'Triple Tick is connected ✅' }), 'Reply sent')}>Reply to it</button>
            : <p className="muted small" aria-live="polite">Waiting for a message…</p>}
        </Step>
        <Step k="health">
          {health ? <Checks checks={health.checks} onFix={() => void act(() => api.post(`/channels/${id}/subscribe`), 'Subscribed')} /> : <p className="muted">Checking…</p>}
          <button type="button" className="btn small" onClick={() => refreshHealth()}>Check again</button>
        </Step>
      </>}
      <div className="row"><button type="button" className="btn" onClick={onClose}>Close</button></div>
    </div>
  );
}
