import { memo, Suspense, lazy, useState, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Lightweight wrapper that renders GitHub-flavored Markdown. Heavier
 *  highlight/KaTeX/Mermaid features are layered in by the Chat page. */
function MdInnerImpl({ children }: { children: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}

export default memo(MdInnerImpl);
