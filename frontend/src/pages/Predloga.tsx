import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Trash2, History, X } from 'lucide-react';
import { api } from '../hooks/useApi';
import { useWebSocket } from '../hooks/useWebSocket';

/*
 * «Предложка» (/predloga) — совместные заметки-табличка.
 * Доступ — та же сессия сайта (whitelisted-почта); без токена — экран входа.
 * Live: WS шлёт только пинг «изменилось» (текст НЕ едет по открытому WS) —
 * страница перечитывает через авторизованный REST; локально редактируемые
 * строки при этом не перетираются. Над строкой — аватарка того, кто её
 * сейчас печатает; справа сверху — история правок по датам.
 */

interface Note {
  id: number;
  text: string;
  position: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  created_by_name: string | null;
  created_by_picture: string | null;
  updated_by_name: string | null;
  updated_by_picture: string | null;
}

interface Hist {
  id: number;
  note_id: number | null;
  action: 'create' | 'edit' | 'delete';
  old_text: string | null;
  new_text: string | null;
  by_name: string | null;
  by_name_current: string | null;
  by_picture: string | null;
  created_at: string;
}

const card: React.CSSProperties = {
  background: 'rgba(255,255,255,0.03)',
  border: '1px solid rgba(255,255,255,0.06)',
  borderRadius: '14px',
};

function Avatar({ src, name, size = 22 }: { src: string | null; name: string | null; size?: number }) {
  const letter = (name || '?').trim().charAt(0).toUpperCase();
  return src ? (
    <img src={src} alt="" referrerPolicy="no-referrer" style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0, objectFit: 'cover',
      border: '1px solid rgba(255,255,255,0.12)',
    }} />
  ) : (
    <div style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0,
      background: 'rgba(160,112,255,0.25)', color: '#a070ff',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontSize: size * 0.5, fontWeight: 700, border: '1px solid rgba(160,112,255,0.3)',
    }}>{letter}</div>
  );
}

function timeHHMM(iso: string): string {
  try { return new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}

export default function Predloga() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [authErr, setAuthErr] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<Hist[] | null>(null);
  const [typing, setTyping] = useState<Record<number, { name: string; picture: string | null; ts: number }>>({});
  const [focusId, setFocusId] = useState<number | null>(null);

  // id → локальный несохранённый текст: refetch не должен перетирать набор
  const dirty = useRef<Map<number, string>>(new Map());
  const saveTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const lastTypingSent = useRef(0);
  const reloadTimer = useRef<ReturnType<typeof setTimeout>>();

  const load = useCallback(async () => {
    try {
      const rows = await api.get<Note[]>('/api/predloga');
      setNotes(rows.map(r => dirty.current.has(r.id) ? { ...r, text: dirty.current.get(r.id)! } : r));
      setLoaded(true);
    } catch (e: any) {
      if (String(e?.message || '').includes('unauthorized')) setAuthErr(true);
      setLoaded(true);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useWebSocket((msg: any) => {
    if (msg?.type === 'predloga_changed') {
      clearTimeout(reloadTimer.current);
      reloadTimer.current = setTimeout(load, 250);
    }
    if (msg?.type === 'predloga_typing' && msg.note_id != null) {
      setTyping(t => ({ ...t, [msg.note_id]: { name: msg.name, picture: msg.picture || null, ts: Date.now() } }));
    }
  });

  // Индикатор печати гаснет через 4с тишины
  useEffect(() => {
    const i = setInterval(() => setTyping(t => {
      const now = Date.now();
      let changed = false;
      const n: typeof t = { ...t };
      for (const k of Object.keys(n)) {
        if (now - n[+k].ts > 4000) { delete n[+k]; changed = true; }
      }
      return changed ? n : t;
    }), 1500);
    return () => clearInterval(i);
  }, []);

  const scheduleSave = (id: number, text: string) => {
    dirty.current.set(id, text);
    clearTimeout(saveTimers.current.get(id));
    saveTimers.current.set(id, setTimeout(async () => {
      try {
        await api.put(`/api/predloga/${id}`, { text });
        if (dirty.current.get(id) === text) dirty.current.delete(id);
      } catch { /* остаётся dirty — уйдёт со следующим сейвом */ }
    }, 700));
    // присутствие: не чаще раза в 2с
    const now = Date.now();
    if (now - lastTypingSent.current > 2000) {
      lastTypingSent.current = now;
      api.post('/api/predloga/typing', { note_id: id }).catch(() => {});
    }
  };

  const onEdit = (id: number, text: string) => {
    setNotes(ns => ns.map(n => n.id === id ? { ...n, text } : n));
    scheduleSave(id, text);
  };

  const addNote = async () => {
    try {
      const r = await api.post<{ id: number }>('/api/predloga', { text: '' });
      await load();
      setTimeout(() => document.getElementById(`predloga-ta-${r.id}`)?.focus(), 50);
    } catch { /* ws-пинг всё равно дотянет список */ }
  };

  const delNote = async (id: number) => {
    if (!window.confirm('Удалить заметку? Она останется в истории.')) return;
    try { await api.delete(`/api/predloga/${id}`); dirty.current.delete(id); await load(); } catch {}
  };

  const openHistory = async () => {
    setHistoryOpen(true);
    try { setHistory(await api.get<Hist[]>('/api/predloga/history')); } catch { setHistory([]); }
  };

  if (authErr) {
    return (
      <div style={{ minHeight: '100vh', background: '#050508', color: 'rgba(255,255,255,0.9)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'inherit', padding: 20 }}>
        <div style={{ ...card, padding: '28px 32px', textAlign: 'center', maxWidth: 380 }}>
          <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 10 }}>Нужен вход</div>
          <div style={{ fontSize: 13, color: 'rgba(255,255,255,0.4)', lineHeight: 1.5 }}>
            Предложка доступна только своим. Войди на{' '}
            <a href="/" style={{ color: '#a070ff' }}>главной</a> через Google и вернись сюда.
          </div>
        </div>
      </div>
    );
  }

  // История, сгруппированная по датам
  const histGroups: { date: string; items: Hist[] }[] = [];
  if (history) {
    for (const h of history) {
      const d = new Date(h.created_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
      const g = histGroups[histGroups.length - 1];
      if (g && g.date === d) g.items.push(h); else histGroups.push({ date: d, items: [h] });
    }
  }
  const ACTION_LABEL: Record<Hist['action'], { text: string; color: string }> = {
    create: { text: 'добавил(а)', color: '#00c878' },
    edit: { text: 'изменил(а)', color: '#ffc800' },
    delete: { text: 'удалил(а)', color: '#ff5959' },
  };

  return (
    <div style={{ minHeight: '100vh', background: '#050508', color: 'rgba(255,255,255,0.9)', padding: '0 14px 60px' }}>
      <div style={{ maxWidth: 820, margin: '0 auto', paddingTop: 26 }}>
        {/* Шапка */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
          <div>
            <div style={{ fontSize: 22, fontWeight: 800 }}>Предложка</div>
            <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.35)', marginTop: 3 }}>
              общие заметки · правки видны всем сразу
            </div>
          </div>
          <button onClick={openHistory} title="История изменений" style={{
            ...card, display: 'flex', alignItems: 'center', gap: 7, padding: '9px 14px',
            color: 'rgba(255,255,255,0.7)', fontSize: 13, cursor: 'pointer',
          }}>
            <History size={15} /> История
          </button>
        </div>

        {/* Заметки */}
        {!loaded && <div style={{ color: 'rgba(255,255,255,0.3)', fontSize: 13, padding: 20 }}>Загрузка…</div>}
        {loaded && notes.length === 0 && (
          <div style={{ ...card, padding: 24, textAlign: 'center', color: 'rgba(255,255,255,0.35)', fontSize: 13 }}>
            Пока пусто — добавь первую заметку
          </div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {notes.map(n => {
            const t = typing[n.id];
            const showTyping = t && focusId !== n.id;
            return (
              <div key={n.id} style={{ ...card, padding: '12px 14px', position: 'relative' }}>
                {showTyping && (
                  <div style={{
                    position: 'absolute', top: -11, left: 14, display: 'flex', alignItems: 'center', gap: 6,
                    background: '#14141c', border: '1px solid rgba(160,112,255,0.3)', borderRadius: 999,
                    padding: '2px 9px 2px 3px', fontSize: 11, color: '#a070ff', zIndex: 2,
                  }}>
                    <Avatar src={t.picture} name={t.name} size={16} />
                    {t.name} печатает…
                  </div>
                )}
                <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                  <div title={`Последним правил(а): ${n.updated_by_name || n.updated_by || '—'}`}
                       style={{ paddingTop: 3 }}>
                    <Avatar src={n.updated_by_picture || n.created_by_picture} name={n.updated_by_name || n.created_by_name} />
                  </div>
                  <textarea
                    id={`predloga-ta-${n.id}`}
                    value={n.text}
                    onChange={e => onEdit(n.id, e.target.value)}
                    onFocus={() => setFocusId(n.id)}
                    onBlur={() => setFocusId(f => (f === n.id ? null : f))}
                    placeholder="Пиши сюда…"
                    rows={Math.max(1, n.text.split('\n').length)}
                    style={{
                      flex: 1, background: 'transparent', border: 'none', outline: 'none', resize: 'none',
                      color: 'rgba(255,255,255,0.9)', fontSize: 14, lineHeight: 1.55, fontFamily: 'inherit',
                      padding: '2px 0', minHeight: 24,
                    }}
                  />
                  <button onClick={() => delNote(n.id)} title="Удалить" style={{
                    background: 'none', border: 'none', cursor: 'pointer',
                    color: 'rgba(255,255,255,0.22)', padding: 4,
                  }}
                    onMouseEnter={e => (e.currentTarget.style.color = '#ff5959')}
                    onMouseLeave={e => (e.currentTarget.style.color = 'rgba(255,255,255,0.22)')}
                  ><Trash2 size={15} /></button>
                </div>
                <div style={{ fontSize: 10.5, color: 'rgba(255,255,255,0.22)', marginTop: 6, paddingLeft: 32 }}>
                  {n.updated_by_name || n.updated_by || '—'} · {timeHHMM(n.updated_at)}
                </div>
              </div>
            );
          })}
        </div>

        {loaded && (
          <button onClick={addNote} style={{
            ...card, width: '100%', marginTop: 12, padding: '12px 0', cursor: 'pointer',
            color: 'rgba(255,255,255,0.45)', fontSize: 13, display: 'flex',
            alignItems: 'center', justifyContent: 'center', gap: 7,
          }}>
            <Plus size={15} /> Добавить заметку
          </button>
        )}
      </div>

      {/* Панель истории */}
      {historyOpen && (
        <div style={{
          position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(400px, 100vw)',
          background: '#0a0a10', borderLeft: '1px solid rgba(255,255,255,0.08)',
          zIndex: 100, display: 'flex', flexDirection: 'column',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '16px 18px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>История изменений</div>
            <button onClick={() => setHistoryOpen(false)} style={{
              background: 'none', border: 'none', color: 'rgba(255,255,255,0.4)', cursor: 'pointer', padding: 4,
            }}><X size={17} /></button>
          </div>
          <div style={{ overflowY: 'auto', flex: 1, padding: '12px 18px 30px' }}>
            {history === null && <div style={{ color: 'rgba(255,255,255,0.3)', fontSize: 13 }}>Загрузка…</div>}
            {history !== null && histGroups.length === 0 && (
              <div style={{ color: 'rgba(255,255,255,0.3)', fontSize: 13 }}>Изменений пока нет</div>
            )}
            {histGroups.map(g => (
              <div key={g.date} style={{ marginBottom: 18 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'rgba(255,255,255,0.35)',
                  textTransform: 'uppercase', letterSpacing: '0.5px', margin: '6px 0 8px' }}>{g.date}</div>
                {g.items.map(h => {
                  const al = ACTION_LABEL[h.action];
                  const snippet = (h.action === 'delete' ? h.old_text : h.new_text) || '';
                  return (
                    <div key={h.id} style={{ ...card, padding: '9px 11px', marginBottom: 7 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                        <Avatar src={h.by_picture} name={h.by_name_current || h.by_name} size={18} />
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>{h.by_name_current || h.by_name || h.action}</span>
                        <span style={{ fontSize: 11.5, color: al.color }}>{al.text}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'rgba(255,255,255,0.25)' }}>
                          {timeHHMM(h.created_at)}
                        </span>
                      </div>
                      {h.action === 'edit' && h.old_text ? (
                        <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.45 }}>
                          <div style={{ color: 'rgba(255,89,89,0.55)', textDecoration: 'line-through',
                            whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                            {h.old_text.slice(0, 160)}{h.old_text.length > 160 ? '…' : ''}
                          </div>
                          <div style={{ color: 'rgba(255,255,255,0.75)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                            {snippet.slice(0, 160)}{snippet.length > 160 ? '…' : ''}
                          </div>
                        </div>
                      ) : (
                        <div style={{ marginTop: 6, fontSize: 12, color: 'rgba(255,255,255,0.55)',
                          whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.45 }}>
                          {snippet.slice(0, 160)}{snippet.length > 160 ? '…' : ''}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
