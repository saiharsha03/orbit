// Claude's multiple-choice question (AskUserQuestion) and a permission request, as one card: the question, its options
// as rows you can click or pick with the number keys, a row for your own answer, then Answer. Enter sends once every
// question has an answer. Typing in the chat instead also ends it (Claude reads that message).
import { useRef, useState } from 'react'
import { answerParts, answersFromResult, buildAnswers, parseQuestions, type AskQuestion } from '../../shared/askCore'
import { permissionAsk } from '../../shared/permissionCore'
import { useThreadStatus } from './statusStore'

export function AskCard({ tabId, id, input, open, result }: { tabId: string; id: string; input: unknown; open: boolean; result?: unknown }) {
  const qs = parseQuestions(input)
  const [picks, setPicks] = useState<string[][]>(() => (qs ?? []).map(() => []))
  const [other, setOther] = useState<string[]>(() => (qs ?? []).map(() => ''))
  const [err, setErr] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<Record<string, string> | null>(null)
  const box = useRef<HTMLDivElement>(null)
  if (!qs) return null
  const perm = permissionAsk(qs)
  if (perm) return <PermissionCard tabId={tabId} id={id} q={qs[0]} perm={perm} open={open} />
  const answers = buildAnswers(qs, picks, other)
  const toggle = (i: number, label: string, multi: boolean) => {
    setPicks((p) => p.map((x, j) => (j !== i ? x : multi ? (x.includes(label) ? x.filter((l) => l !== label) : [...x, label]) : [label])))
    if (!multi) setOther((x) => x.map((v, j) => (j === i ? '' : v)))
  }
  const submit = async () => {
    if (!answers) return
    setSending(true); setErr('')
    const ok = await window.api.chatAnswer(tabId, id, answers).catch(() => false)
    if (!ok) { setErr('That question is no longer open'); setSending(false) } else setSent(answers)
  }
  // the question the number keys pick for: the first one with no answer yet, else the first
  const target = () => { const i = qs.findIndex((_q, j) => !picks[j].length && !other[j].trim()); return i < 0 ? 0 : i }
  const keys = (e: React.KeyboardEvent) => {
    if (!open) return
    const typing = (e.target as HTMLElement).tagName === 'INPUT' && (e.target as HTMLInputElement).type === 'text'
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); if (answers && !sending) void submit(); return }
    if (!typing && !e.ctrlKey && !e.altKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
      const i = target(), o = qs[i].options[Number(e.key) - 1]
      if (o) { e.preventDefault(); e.stopPropagation(); toggle(i, o.label, qs[i].multiSelect) }
    }
  }
  // answered: what was said, from the tool's result (it survives a reload), else what this card just sent
  const given = open ? {} : { ...(sent ?? {}), ...answersFromResult(qs, result) }
  const picked = (i: number, label: string) => picks[i].includes(label) && !(!qs[i].multiSelect && other[i].trim())
  return (
    <div className={`askcard ask2${open ? '' : ' done'}`} data-testid="ask-card" ref={box} tabIndex={open ? 0 : -1} onKeyDown={keys}>
      {qs.map((q, i) => (
        <div key={i} className="askq">
          {q.header && <div className="ask2-head">{q.header}</div>}
          <div className="asktext">{q.question}</div>
          {open && (
            <div className="ask2-opts" role={q.multiSelect ? 'group' : 'radiogroup'}>
              {q.options.map((o, n) => (
                <button key={o.label} type="button" role={q.multiSelect ? 'checkbox' : 'radio'} aria-checked={picked(i, o.label)} className={`ask2-opt${picked(i, o.label) ? ' on' : ''}`}
                  onClick={() => toggle(i, o.label, q.multiSelect)} data-testid="ask-option">
                  <span className="ask2-key">{n + 1}</span>
                  <span className="ask2-body"><span className="ask2-label">{o.label}</span>{o.description && <span className="ask2-desc">{o.description.replace(/\.$/, '')}</span>}</span>
                  <i className={`codicon codicon-${picked(i, o.label) ? 'check' : 'blank'}`} aria-hidden />
                </button>
              ))}
              <label className={`ask2-opt ask2-own${other[i].trim() ? ' on' : ''}`}>
                <span className="ask2-key"><i className="codicon codicon-edit" aria-hidden /></span>
                <input type="text" className="ask2-input" placeholder="Something else: type your own answer" value={other[i]} onChange={(e) => { const v = e.target.value; setOther((x) => x.map((s, j) => (j === i ? v : s))) }} data-testid="ask-other" />
              </label>
            </div>
          )}
          {!open && given[q.question] !== undefined && (() => {
            const a = answerParts(q, given[q.question])
            return (
              <div className="ask2-given" data-testid="ask-given">
                {a.picked.map((o) => (
                  <div key={o.label} className="ask2-opt on ask2-was">
                    <span className="ask2-key"><i className="codicon codicon-check" aria-hidden /></span>
                    <span className="ask2-body"><span className="ask2-label">{o.label}</span>{o.description && <span className="ask2-desc">{o.description.replace(/\.$/, '')}</span>}</span>
                  </div>
                ))}
                {a.typed && (
                  <div className="ask2-opt on ask2-was">
                    <span className="ask2-key"><i className="codicon codicon-edit" aria-hidden /></span>
                    <span className="ask2-body"><span className="ask2-desc">You typed</span><span className="ask2-label ask2-typed">{a.typed}</span></span>
                  </div>
                )}
              </div>
            )
          })()}
        </div>
      ))}
      {open
        ? <div className="ask2-foot"><span className="hint">{qs.some((q) => q.multiSelect) ? 'Pick any that apply' : 'Pick one'} with a click or the number keys. Enter sends. Or just reply below.</span>{err && <span className="s-fail">{err}</span>}<button className="primary" disabled={!answers || sending} onClick={() => void submit()} data-testid="ask-submit">{sending ? 'Sending' : 'Answer'}</button></div>
        : <div className="hint">{qs.every((q) => given[q.question] !== undefined) ? 'Answered' : qs.some((q) => given[q.question] !== undefined) ? 'Partly answered' : 'Closed without an answer from this card: declined, or replied to in the chat'}</div>}
    </div>
  )
}

// A permission request (a command, a file change, a tool) as a small card: who wants to do what, the command or file in
// one mono line, and Deny, Always in this thread, Allow. The one amber button is Allow. Any agent's ask comes this way:
// Claude's in Manual or Accept edits, every Codex and Gemini command. The phone gets the same three answers.
function PermissionCard({ tabId, id, q, perm, open }: { tabId: string; id: string; q: AskQuestion; perm: NonNullable<ReturnType<typeof permissionAsk>>; open: boolean }) {
  const st = useThreadStatus(tabId)
  const [sent, setSent] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const who = st.agent === 'codex' ? 'Codex' : st.agent === 'gemini' ? 'Gemini' : 'Claude'
  const answer = async (label: string) => {
    setErr('')
    const ok = await window.api.chatAnswer(tabId, id, { [q.question]: label }).catch(() => false)
    if (ok) setSent(label); else setErr('This request is no longer open')
  }
  const keys = (e: React.KeyboardEvent) => {
    if (!open || sent) return
    const k = e.key.toLowerCase()
    if (k === 'a' || k === 'd' || k === 't') { e.preventDefault(); e.stopPropagation(); void answer(k === 'a' ? perm.allow : k === 'd' ? perm.deny : perm.always ?? perm.allow) }
  }
  const done = !open || sent
  return (
    <div className={`permcard${done ? ' done' : ''}`} data-testid="ask-card" data-kind="permission" tabIndex={open ? 0 : -1} onKeyDown={keys}>
      <div className="permcard-h"><i className={`codicon codicon-${perm.icon}`} aria-hidden /><span>{who} wants to {perm.verb}</span></div>
      <div className="permcard-b"><code data-testid="perm-what">{perm.what}</code></div>
      {done
        ? <div className="permcard-a"><span className="hint" data-testid="perm-given">{sent ? (sent === perm.deny ? 'Denied' : sent === perm.always ? 'Allowed for this thread' : 'Allowed') : 'Closed: answered elsewhere, or the turn ended'}</span></div>
        : <div className="permcard-a">
            {err && <span className="s-fail">{err}</span>}
            <span className="hint">A allow, D deny{perm.always ? ', T always' : ''}</span>
            <button type="button" className="btn btn-quiet" onClick={() => void answer(perm.deny)} data-testid="perm-deny">Deny</button>
            {perm.always && <button type="button" className="btn btn-quiet" onClick={() => void answer(perm.always!)} title={`Do not ask again for ${perm.tool} in this thread`} data-testid="perm-always">Always in this thread</button>}
            <button type="button" className="btn perm-allow" onClick={() => void answer(perm.allow)} data-testid="perm-allow">Allow</button>
          </div>}
    </div>
  )
}
