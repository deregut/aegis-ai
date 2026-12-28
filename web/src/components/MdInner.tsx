import { currentTheme } from '../theme';
import { memo, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';

/** Mermaid is large: loaded only when a ```mermaid block is rendered. */
function Mermaid({ code }: { code: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let cancelled = false;
    import('mermaid')
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({ startOnLoad: false, theme: currentTheme() === 'light' ? 'default' : 'dark', securityLevel: 'strict' });
        const { svg } = await mermaid.render(`m${Math.random().toString(36).slice(2)}`, code);
        if (!cancelled && ref.current) ref.current.innerHTML = svg;
      })
      .catch((e) => !cancelled && setErr(String(e?.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [code]);
  if (err) return <pre style={{ color: 'var(--danger)' }}>{code}</pre>;
  return <div ref={ref} />;
}

/** Code block with its language and a Copy button. */
function Pre(props: any) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const lang = /language-(\w+)/.exec(props.children?.props?.className ?? '')?.[1];
  if (lang === 'mermaid') return <>{props.children}</>;
  return (
    <div style={{ position: 'relative' }}>
      <div style={{ position: 'absolute', top: 6, right: 8, display: 'flex', gap: 8, alignItems: 'center', fontSize: 11, color: 'var(--faint-2)' }}>
        {lang && <span>{lang}</span>}
        <button
          onClick={() => {
            navigator.clipboard?.writeText(ref.current?.innerText ?? '');
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          style={{ background: 'var(--border-2)', border: '1px solid var(--border-3)', borderRadius: 6, color: 'var(--text-2)', fontSize: 11, padding: '2px 8px', cursor: 'pointer' }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre ref={ref} {...props} />
    </div>
  );
}

function MdInnerImpl({ children }: { children: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, [rehypeHighlight, { detect: true }]]}
        components={{
          code(props) {
            const { className, children: c, ...rest } = props as any;
            if (/language-mermaid/.test(className ?? '')) return <Mermaid code={String(c).replace(/\n$/, '')} />;
            return (
              <code className={className} {...rest}>
                {c}
              </code>
            );
          },
          pre: Pre,
          a(props) {
            return <a {...props} target="_blank" rel="noopener noreferrer" />;
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

export default memo(MdInnerImpl);
