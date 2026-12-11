import { useEffect, useRef, useState } from 'react';
import { api, onLive } from '../lib/api';
import { connect, createPeer, finishGathering, type Peer } from '../lib/call';
import { clock, PageHead, Rich, useApp, useData } from '../lib/ui';

/** Play the customer. Messages take the same path through the system as real ones. */
export function Simulator() {
  const { toast } = useApp();
  const { data: channels } = useData<any[]>(() => api.get('/channels'));
  const sims = channels?.filter((c) => c.type === 'simulator') ?? [];
  const [channelId, setChannelId] = useState<number>();
  const [from, setFrom] = useState('+15550199');
  const [name, setName] = useState('Casey Tester');
  // "Hide my number": like a WhatsApp user with a username, the business only sees a user id and the username.
  const [hide, setHide] = useState(false);
  const who: { bsuid?: string; username?: string; from?: string } = hide ? { bsuid: `US.SIM${from.replace(/\D/g, '')}`, username: name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') } : { from };
  const [text, setText] = useState('');
  const channel = channelId ?? sims[0]?.id;
  const { data: thread, refresh } = useData<any[]>(
    () => (channel ? api.get(`/simulator/thread?channelId=${channel}&${hide ? `bsuid=${encodeURIComponent(who.bsuid!)}` : `from=${encodeURIComponent(from)}`}`) : Promise.resolve([])), [channel, from, hide],
  );
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => onLive((e) => { if (e.type === 'message') refresh(); }), [refresh]);
  useEffect(() => { scroller.current?.scrollTo({ top: 1e9 }); }, [thread?.length]);

  // The customer's end of a call. Real audio over WebRTC, with this page as the phone.
  const peer = useRef<Peer | undefined>(undefined);
  const [call, setCall] = useState<{ id: number; state: string } | null>(null);
  const [ringing, setRinging] = useState<any>();
  const hangupLocal = () => { peer.current?.close(); peer.current = undefined; setCall(null); };

  const checkCalls = async () => {
    if (!channel) return;
    const live: any[] = await api.get(`/simulator/calls?channelId=${channel}&from=${encodeURIComponent(from)}`);
    const mine = callRef.current;
    const current = live.find((c) => c.id === mine?.id);
    if (mine && !current) hangupLocal();
    if (mine && current?.status === 'active' && current.direction === 'in' && current.sdp_answer && peer.current?.pc.signalingState === 'have-local-offer') {
      await connect(peer.current, 'answer', current.sdp_answer);
      setCall({ id: mine.id, state: 'Connecting…' });
    }
    setRinging(live.find((c) => c.direction === 'out' && c.status === 'ringing'));
  };
  const callRef = useRef(call);
  callRef.current = call;
  useEffect(() => { checkCalls(); return onLive((e) => { if (e.type === 'call') checkCalls(); }); }, [channel, from]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => hangupLocal, []);

  /** The label follows the real connection, so it can't claim audio that isn't flowing. */
  const watch = (p: Peer) => p.pc.addEventListener('connectionstatechange', () => {
    const state = { connected: 'Connected', failed: 'No audio: blocked by a firewall' }[p.pc.connectionState as string];
    if (state) setCall((c) => c && { ...c, state });
  });

  const callBusiness = async () => {
    try {
      const { iceServers } = await api.get('/calls/config');
      const p = await createPeer(iceServers);
      peer.current = p;
      watch(p);
      await p.pc.setLocalDescription(await p.pc.createOffer());
      await finishGathering(p.pc);
      const { id } = await api.post('/simulator/call', { channelId: channel, from, name, sdp: p.pc.localDescription!.sdp });
      setCall({ id, state: 'Ringing…' });
    } catch (e) {
      hangupLocal();
      toast((e as Error).message, 'error');
    }
  };

  const pickUp = async () => {
    try {
      const { iceServers } = await api.get('/calls/config');
      const p = await createPeer(iceServers);
      peer.current = p;
      watch(p);
      await connect(p, 'offer', ringing.sdp_offer);
      await p.pc.setLocalDescription(await p.pc.createAnswer());
      await finishGathering(p.pc);
      await api.post(`/simulator/calls/${ringing.id}/answer`, { sdp: p.pc.localDescription!.sdp });
      setCall({ id: ringing.id, state: 'Connecting…' });
      setRinging(undefined);
    } catch (e) {
      hangupLocal();
      toast((e as Error).message, 'error');
    }
  };

  const endCall = async (id: number) => {
    await api.post(`/simulator/calls/${id}/hangup`).catch(() => {});
    hangupLocal();
    setRinging(undefined);
  };

  const say = async (body: string) => {
    if (!body.trim()) return;
    try {
      await api.post('/simulator/inbound', { channelId: channel, ...who, name, body });
      setText('');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const sendExtra = async (extra: object) => {
    try {
      await api.post('/simulator/inbound', { channelId: channel, ...who, name, ...extra });
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const lastBusiness = [...(thread ?? [])].reverse().find((m) => m.direction === 'out');

  const submitForm = async (form: Record<string, string>) => {
    try {
      await api.post('/simulator/inbound', { channelId: channel, ...who, name, form });
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className="page">
      <PageHead title="Simulator" sub="A pretend customer phone. Test bots, the inbox and broadcasts without a Meta account." />
      <div className="grid-2">
        <section className="card form">
          <h3>Who are you playing?</h3>
          <label>Channel<select value={channel ?? ''} onChange={(e) => setChannelId(Number(e.target.value))}>{sims.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>Phone<input value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="row"><input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> Hide my number (username only)</label>
          <h3>Send something else</h3>
          <div className="chips">
            <button className="chip" onClick={() => sendExtra({ voice: true })}>🎤 Voice note</button>
            <button className="chip" onClick={() => sendExtra({ location: { lat: 12.9716, lng: 77.5946, name: 'Our shop' } })}>📍 Location</button>
            <button className="chip" disabled={!lastBusiness} onClick={() => lastBusiness && sendExtra({ reactionTo: lastBusiness.id, emoji: '👍' })}>👍 React to last reply</button>
          </div>
          <h3>Break it</h3>
          <label>Make the next reply fail like Meta would<select value="" aria-label="Break the next send" onChange={(e) => { if (e.target.value && channel) api.post('/simulator/break', { channelId: channel, code: Number(e.target.value) }).then(() => toast('The next reply will fail'), (err) => toast(err.message, 'error')); }}>
            <option value="">Pick a problem…</option>
            <option value="190">190: access token expired</option><option value="131031">131031: account locked</option><option value="368">368: policy restriction</option>
            <option value="131042">131042: payment problem</option><option value="131047">131047: 24-hour window closed</option><option value="130429">130429: rate limit</option>
          </select></label>
          <h3>Try saying</h3>
          <div className="chips">
            {['menu', 'How long does shipping take?', 'This is terrible, I want a refund', 'STOP', 'START'].map((s) => <button key={s} className="chip" onClick={() => say(s)}>{s}</button>)}
          </div>
          <p className="muted small">Open the Inbox in another tab to reply as the team. The ticks update live.</p>
        </section>
        <div className="phone" aria-label="Simulated phone">
          <header className="row" style={{ justifyContent: 'space-between' }}>
            <span>{sims.find((c) => c.id === channel)?.name ?? 'Business'}</span>
            {!call && !ringing && <button className="btn small" onClick={callBusiness}>📞 Call</button>}
          </header>
          {ringing && !call && (
            <div className="sim-call"><b>📞 The business is calling</b>
              <div className="row"><button className="btn small primary" onClick={pickUp}>Answer</button><button className="btn small" onClick={() => endCall(ringing.id)}>Decline</button></div>
            </div>
          )}
          {call && <div className="sim-call"><b data-testid="sim-call-state">{call.state}</b><button className="btn small" onClick={() => endCall(call.id)}>Hang up</button></div>}
          <div className="messages" ref={scroller}>
            {thread?.map((m) => (
              <div key={m.id} className={`bubble ${m.direction === 'in' ? 'out' : 'in'}`}>
                <div className="body"><Rich text={m.body || (m.payload.voice ? '🎤 Voice message' : m.payload.mediaFile ? `📎 ${m.payload.fileName ?? 'File'}` : '')} /></div>
                {m.payload.form && <SimForm form={m.payload.form} onSubmit={(answers) => submitForm(answers)} />}
                {[...(m.payload.options ?? []), ...(m.payload.buttons ?? [])].length > 0 && (
                  <div className="opts">{[...(m.payload.options ?? []), ...(m.payload.buttons ?? [])].map((o: string) => <button key={o} className="opt" onClick={() => say(o)}>{o}</button>)}</div>
                )}
                <div className="stamp"><time>{clock(m.created_at)}</time></div>
              </div>
            ))}
          </div>
          <form onSubmit={(e) => { e.preventDefault(); say(text); }}>
            <input placeholder="Message" aria-label="Customer message" value={text} onChange={(e) => setText(e.target.value)} />
            <button className="btn primary">Send</button>
          </form>
        </div>
      </div>
    </div>
  );
}

function SimForm({ form, onSubmit }: { form: any; onSubmit: (answers: Record<string, string>) => void }) {
  const [open, setOpen] = useState(false);
  if (!open) return <div className="opts"><button className="opt" onClick={() => setOpen(true)}>{form.cta}</button></div>;
  return (
    <form
      className="sim-form"
      onSubmit={(e) => { e.preventDefault(); onSubmit(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>); setOpen(false); }}
    >
      {form.fields.map((f: any) => (
        <label key={f.name}>{f.label}
          {f.type === 'select'
            ? <select name={f.name}>{f.options?.map((o: string) => <option key={o}>{o}</option>)}</select>
            : <input name={f.name} required />}
        </label>
      ))}
      <button className="btn small primary">Submit</button>
    </form>
  );
}
