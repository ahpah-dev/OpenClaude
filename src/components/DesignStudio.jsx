import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  ArrowUp,
  Square,
  Plus,
  Monitor,
  Tablet,
  Smartphone,
  Download,
  ExternalLink,
  RotateCcw,
  Copy,
  Check,
  Code2,
  Eye,
  Palette,
  History,
  Save,
  ZoomIn,
  ZoomOut,
  Brain,
  ChevronRight,
  Wand2,
} from 'lucide-react';
import { ClaudeStarburst } from './ClaudeIcons.jsx';
import MarkdownRenderer from './MarkdownRenderer.jsx';
import { apiRequest, consumeSSE } from '../lib/api.js';

const DEVICES = [
  { id: 'desktop', label: 'Desktop', Icon: Monitor, width: 1280 },
  { id: 'tablet', label: 'Tablet', Icon: Tablet, width: 820 },
  { id: 'mobile', label: 'Mobile', Icon: Smartphone, width: 390 },
];

const STARTERS = [
  'A landing page for a minimalist note-taking app with a warm, editorial feel',
  'A dark analytics dashboard with KPI cards, a line chart and a recent activity table',
  'A mobile onboarding flow for a plant-care app, three screens side by side',
  'A pricing page with three tiers and a monthly/yearly toggle',
];

const QUICK_TWEAKS = [
  'Make it dark mode',
  'Try a bolder, more playful style',
  'Increase whitespace and simplify',
  'Show 3 different directions',
];

// Pull every ```html block (closed or still streaming) out of a model reply.
function parseDesignReply(text) {
  const variants = [];
  let prose = '';
  const re = /(?:###\s*Variant:\s*([^\n]+)\n+)?```html\s*\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    prose += text.slice(last, m.index);
    last = re.lastIndex;
    variants.push({ name: (m[1] || '').trim(), html: m[2] });
  }
  prose += text.slice(last);
  return { prose: prose.trim(), variants: variants.map((v, i) => ({ ...v, name: v.name || `Design ${i + 1}` })) };
}

function titleOf(html, fallback) {
  const t = /<title>([^<]{1,60})<\/title>/i.exec(html || '');
  return t ? t[1].trim() : fallback;
}

export default function DesignStudio({ selectedBackend, selectedModel, modelsData, onSelectModel, extendedThinking }) {
  const [messages, setMessages] = useState([]); // { id, role, content, thinking }
  const [prompt, setPrompt] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [device, setDevice] = useState('desktop');
  const [zoom, setZoom] = useState(0); // 0 = fit
  const [view, setView] = useState('preview'); // preview | code
  const [activeIdx, setActiveIdx] = useState(0); // variant index in the current version
  const [versionIdx, setVersionIdx] = useState(-1); // -1 = latest
  const [copied, setCopied] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');
  const [liveHtml, setLiveHtml] = useState('');
  const [stageWidth, setStageWidth] = useState(900);
  const abortRef = useRef(null);
  const chatRef = useRef(null);
  const stageRef = useRef(null);
  const liveTimer = useRef(null);

  // Every assistant reply that produced HTML is one version.
  const versions = useMemo(
    () =>
      messages
        .filter((m) => m.role === 'assistant')
        .map((m) => ({ id: m.id, ...parseDesignReply(m.content) }))
        .filter((v) => v.variants.length > 0),
    [messages]
  );
  const version = versionIdx >= 0 ? versions[versionIdx] : versions[versions.length - 1];
  const current = version?.variants[Math.min(activeIdx, (version?.variants.length || 1) - 1)];
  const html = streaming && liveHtml ? liveHtml : current?.html || '';

  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [messages, streaming]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setStageWidth(el.clientWidth));
    ro.observe(el);
    setStageWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const frameWidth = DEVICES.find((d) => d.id === device).width;
  const scale = zoom > 0 ? zoom : Math.min(1, (stageWidth - 48) / frameWidth);

  const send = async (override = null) => {
    const text = (override ?? prompt).trim();
    if (!text || streaming || !selectedModel) return;
    if (!override) setPrompt('');

    const userMsg = { id: `d_${crypto.randomUUID()}`, role: 'user', content: text };
    // Give the model the current design so revisions edit it rather than start over.
    let apiContent = text;
    if (current?.html) {
      apiContent = `Current design (revise this when I ask for changes):\n\`\`\`html\n${current.html.slice(0, 40000)}\n\`\`\`\n\n${text}`;
    }
    const asstId = `d_${crypto.randomUUID()}`;
    let next = [...messages, { ...userMsg, apiContent }, { id: asstId, role: 'assistant', content: '', thinking: '' }];
    setMessages(next);
    setStreaming(true);
    setVersionIdx(-1);
    setActiveIdx(0);
    setView('preview');

    const apiMsgs = next.slice(0, -1).map((m) => ({
      role: m.role,
      // Only the newest user turn carries the full current document, to keep context small.
      content: m.id === userMsg.id ? m.apiContent : m.role === 'assistant' ? m.content.replace(/```html[\s\S]*?```/g, '[design omitted]') : m.content,
    }));

    const controller = new AbortController();
    abortRef.current = controller;
    let acc = '';
    let think = '';
    const patch = (fields) => {
      next = next.map((m) => (m.id === asstId ? { ...m, ...fields } : m));
      setMessages(next);
    };

    try {
      await consumeSSE('/api/chat/stream', {
        body: {
          backend: selectedBackend,
          model: selectedModel,
          messages: apiMsgs,
          designMode: true,
          artifactsEnabled: false,
          extendedThinking,
        },
        signal: controller.signal,
        onEvent: (ev) => {
          if (ev.type === 'thinking' && ev.text) {
            think += ev.text;
            patch({ thinking: think });
          } else if (ev.type === 'content' && ev.text) {
            acc += ev.text;
            patch({ content: acc });
            // Throttle live canvas updates so the iframe is not reloaded on every token.
            if (!liveTimer.current) {
              liveTimer.current = setTimeout(() => {
                liveTimer.current = null;
                const { variants } = parseDesignReply(acc);
                if (variants.length) setLiveHtml(variants[0].html);
              }, 700);
            }
          } else if (ev.type === 'error') {
            acc += `\n\n> **Error:** ${ev.error}`;
            patch({ content: acc });
          }
        },
      });
    } catch (err) {
      if (err.name !== 'AbortError') patch({ content: `${acc}\n\n> **Error:** ${err.message}` });
    } finally {
      clearTimeout(liveTimer.current);
      liveTimer.current = null;
      setLiveHtml('');
      setStreaming(false);
      abortRef.current = null;
    }
  };

  const copyHtml = async () => {
    try {
      await navigator.clipboard.writeText(current?.html || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  const downloadHtml = () => {
    const blob = new Blob([current?.html || ''], { type: 'text/html' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(titleOf(current?.html, 'design') || 'design').replace(/[^\w-]+/g, '-').toLowerCase()}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const openInTab = () => {
    const url = URL.createObjectURL(new Blob([current?.html || ''], { type: 'text/html' }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  const saveToWorkspace = async () => {
    try {
      const name = `designs/${(titleOf(current?.html, 'design') || 'design').replace(/[^\w-]+/g, '-').toLowerCase()}.html`;
      const res = await apiRequest('/api/workspace/file', { method: 'POST', body: { path: name, content: current.html } });
      setSavedMsg(`Saved to ${res.path}`);
    } catch (err) {
      setSavedMsg(err.message);
    }
    setTimeout(() => setSavedMsg(''), 3000);
  };

  const newDesign = () => {
    abortRef.current?.abort();
    setMessages([]);
    setVersionIdx(-1);
    setActiveIdx(0);
  };

  const iconBtn = 'p-1.5 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer disabled:opacity-35';

  return (
    <div className="flex-1 h-full min-w-0 flex overflow-hidden">
      {/* CHAT */}
      <div
        className="w-[380px] xl:w-[430px] h-full flex flex-col shrink-0 border-r"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="px-4 h-11 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Palette size={16} className="text-[#D97757]" />
            <span className="text-[13px] font-medium">Design Studio</span>
          </div>
          {messages.length > 0 && (
            <button type="button" onClick={newDesign} title="New design" className={iconBtn} style={{ color: 'var(--text-muted)' }}>
              <Plus size={15} />
            </button>
          )}
        </div>

        <div ref={chatRef} className="flex-1 overflow-y-auto px-4 pb-4 space-y-5">
          {messages.length === 0 ? (
            <div className="h-full flex flex-col justify-center space-y-5 pb-10">
              <div className="space-y-2">
                <ClaudeStarburst size={30} />
                <h3 className="text-[22px] font-normal leading-tight" style={{ fontFamily: 'var(--font-serif)' }}>
                  What should we <span className="text-[#D97757]">design</span>?
                </h3>
                <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Describe a screen, page or component. Claude designs it live on the canvas, then refine it by chatting.
                </p>
              </div>
              <div className="space-y-1">
                {STARTERS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => send(s)}
                    className="w-full text-left px-3 py-2 rounded-xl text-[12.5px] leading-snug hover:bg-black/5 dark:hover:bg-white/5 transition cursor-pointer"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => {
              if (m.role === 'user') {
                return (
                  <div key={m.id} className="ml-8 rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap" style={{ backgroundColor: 'var(--bg-user-bubble)' }}>
                    {m.content}
                  </div>
                );
              }
              const { prose, variants } = parseDesignReply(m.content);
              const isLast = i === messages.length - 1;
              const vIdx = versions.findIndex((v) => v.id === m.id);
              return (
                <div key={m.id} className="space-y-2.5 text-[13px]">
                  {m.thinking && (
                    <details className="group/think text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      <summary className="flex items-center gap-1.5 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
                        <Brain size={13} className={streaming && isLast ? 'animate-pulse' : ''} />
                        <span>{streaming && isLast && !m.content ? 'Thinking…' : 'Thought process'}</span>
                        <ChevronRight size={11} className="transition-transform group-open/think:rotate-90" />
                      </summary>
                      <div className="mt-1.5 pl-3 border-l whitespace-pre-wrap leading-relaxed max-h-48 overflow-auto" style={{ borderColor: 'var(--border-strong)' }}>
                        {m.thinking}
                      </div>
                    </details>
                  )}
                  {prose && <MarkdownRenderer content={prose} />}
                  {variants.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setVersionIdx(vIdx);
                        setActiveIdx(0);
                        setView('preview');
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl border text-left hover:border-[#D97757]/60 transition cursor-pointer"
                      style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                    >
                      <Palette size={14} className="text-[#D97757] shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12.5px] font-medium truncate">{titleOf(variants[0].html, variants[0].name)}</span>
                        <span className="block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {streaming && isLast ? 'Designing…' : variants.length > 1 ? `${variants.length} variants` : `Version ${vIdx + 1}`}
                        </span>
                      </span>
                      <Eye size={13} style={{ color: 'var(--text-muted)' }} />
                    </button>
                  )}
                  {streaming && isLast && !m.content && !m.thinking && (
                    <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      <ClaudeStarburst size={14} animated />
                      <span>Working…</span>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="px-3 pb-3 pt-1 shrink-0">
          {versions.length > 0 && !streaming && (
            <div className="flex flex-wrap gap-1.5 pb-2">
              {QUICK_TWEAKS.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => send(t)}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] hover:border-[#D97757]/60 cursor-pointer"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                >
                  <Wand2 size={10} className="text-[#D97757]" />
                  {t}
                </button>
              ))}
            </div>
          )}
          <div className="rounded-2xl border p-3 shadow-sm focus-within:border-[#D97757]/60 transition" style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-strong)' }}>
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder={versions.length ? 'Describe a change…' : 'Describe what to design…'}
              className="w-full bg-transparent text-[13px] leading-relaxed resize-none focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 pt-1.5">
              <select
                value={`${selectedBackend}::${selectedModel}`}
                onChange={(e) => {
                  const [b, ...rest] = e.target.value.split('::');
                  onSelectModel?.(b, rest.join('::'));
                }}
                className="text-[11px] px-1.5 py-1 rounded-lg bg-transparent max-w-[220px] truncate cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 focus:outline-none"
                style={{ color: 'var(--text-secondary)' }}
              >
                <optgroup label="Local Ollama">
                  {(modelsData?.ollama?.models || []).map((m) => (
                    <option key={`ol_${m.id}`} value={`ollama::${m.id}`}>
                      Ollama: {m.name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="9Router Gateway">
                  {(modelsData?.nineRouter?.models || []).slice(0, 60).map((m) => (
                    <option key={`9r_${m.id}`} value={`9router::${m.id}`}>
                      9Router: {m.id}
                    </option>
                  ))}
                </optgroup>
              </select>
              {streaming ? (
                <button type="button" onClick={() => abortRef.current?.abort()} title="Stop" className="w-8 h-8 rounded-lg bg-[#141413] dark:bg-[#F2F0E8] text-white dark:text-[#141413] flex items-center justify-center cursor-pointer shrink-0">
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button type="button" disabled={!prompt.trim() || !selectedModel} onClick={() => send()} title="Send" className="w-8 h-8 rounded-lg bg-[#D97757] text-white flex items-center justify-center disabled:opacity-35 cursor-pointer shrink-0">
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* CANVAS */}
      <div className="flex-1 min-w-0 h-full flex flex-col" style={{ backgroundColor: 'var(--bg-surface-2)' }}>
        <div className="h-11 px-3 border-b flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-1 min-w-0">
            {version?.variants.length > 1 &&
              version.variants.map((v, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setActiveIdx(i)}
                  className="px-2.5 py-1 rounded-lg text-xs cursor-pointer shrink-0 max-w-[140px] truncate"
                  style={{
                    backgroundColor: i === activeIdx ? 'var(--bg-surface)' : 'transparent',
                    color: i === activeIdx ? 'var(--text-primary)' : 'var(--text-secondary)',
                    border: `1px solid ${i === activeIdx ? 'var(--border-subtle)' : 'transparent'}`,
                  }}
                >
                  {v.name}
                </button>
              ))}
            {versions.length > 1 && (
              <div className="flex items-center gap-1 ml-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                <History size={12} />
                <select
                  value={versionIdx >= 0 ? versionIdx : versions.length - 1}
                  onChange={(e) => {
                    setVersionIdx(Number(e.target.value));
                    setActiveIdx(0);
                  }}
                  className="bg-transparent cursor-pointer focus:outline-none"
                >
                  {versions.map((_, i) => (
                    <option key={i} value={i}>
                      Version {i + 1}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            {DEVICES.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                title={label}
                onClick={() => setDevice(id)}
                className={iconBtn}
                style={{ color: device === id ? 'var(--accent-claude)' : 'var(--text-secondary)', backgroundColor: device === id ? 'var(--accent-claude-soft)' : undefined }}
              >
                <Icon size={15} />
              </button>
            ))}
            <span className="w-px h-4 mx-1" style={{ backgroundColor: 'var(--border-subtle)' }} />
            <button type="button" title="Zoom out" className={iconBtn} onClick={() => setZoom(Math.max(0.25, +(scale - 0.15).toFixed(2)))}>
              <ZoomOut size={14} />
            </button>
            <button type="button" title="Fit to canvas" className="px-1.5 text-[11px] tabular-nums cursor-pointer rounded hover:bg-black/5 dark:hover:bg-white/10" onClick={() => setZoom(0)}>
              {Math.round(scale * 100)}%
            </button>
            <button type="button" title="Zoom in" className={iconBtn} onClick={() => setZoom(Math.min(2, +(scale + 0.15).toFixed(2)))}>
              <ZoomIn size={14} />
            </button>
            <span className="w-px h-4 mx-1" style={{ backgroundColor: 'var(--border-subtle)' }} />
            <button type="button" title={view === 'preview' ? 'View code' : 'View preview'} className={iconBtn} disabled={!html} onClick={() => setView(view === 'preview' ? 'code' : 'preview')}>
              {view === 'preview' ? <Code2 size={15} /> : <Eye size={15} />}
            </button>
            <button type="button" title="Copy HTML" className={iconBtn} disabled={!current} onClick={copyHtml}>
              {copied ? <Check size={15} className="text-emerald-600" /> : <Copy size={15} />}
            </button>
            <button type="button" title="Download .html" className={iconBtn} disabled={!current} onClick={downloadHtml}>
              <Download size={15} />
            </button>
            <button type="button" title="Save to PC workspace (designs/)" className={iconBtn} disabled={!current} onClick={saveToWorkspace}>
              <Save size={15} />
            </button>
            <button type="button" title="Open in new tab" className={iconBtn} disabled={!current} onClick={openInTab}>
              <ExternalLink size={15} />
            </button>
          </div>
        </div>

        <div ref={stageRef} className="flex-1 min-h-0 overflow-auto relative">
          {savedMsg && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-10 px-3 py-1.5 rounded-lg text-xs shadow border" style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}>
              {savedMsg}
            </div>
          )}
          {!html ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3" style={{ color: 'var(--text-muted)' }}>
              <Palette size={28} className="text-[#D97757]" />
              <p className="text-sm max-w-xs" style={{ color: 'var(--text-secondary)' }}>
                Your design appears here. Switch between desktop, tablet and mobile, zoom, view the code, or export it.
              </p>
            </div>
          ) : view === 'code' ? (
            <pre className="m-0 p-4 text-[12px] leading-[1.6] font-mono whitespace-pre-wrap break-all min-h-full" style={{ backgroundColor: '#181715', color: '#F2F0E8' }}>
              {html}
            </pre>
          ) : (
            <div className="p-6 flex justify-center" style={{ minHeight: '100%' }}>
              <div style={{ width: frameWidth * scale, height: Math.max(600, (stageRef.current?.clientHeight || 700) - 48) * (1) }}>
                <div
                  className="rounded-xl overflow-hidden shadow-lg border bg-white"
                  style={{
                    width: frameWidth,
                    height: (Math.max(600, (stageRef.current?.clientHeight || 700) - 48)) / scale,
                    transform: `scale(${scale})`,
                    transformOrigin: 'top left',
                    borderColor: 'var(--border-strong)',
                  }}
                >
                  <iframe
                    title="Design canvas"
                    srcDoc={html}
                    sandbox="allow-scripts allow-forms allow-popups"
                    className="w-full h-full border-0 bg-white"
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
