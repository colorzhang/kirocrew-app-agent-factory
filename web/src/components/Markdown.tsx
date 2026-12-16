import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cx } from '../lib/format';
import s from './Markdown.module.css';

export interface MarkdownProps {
  /** Markdown source (GFM: tables, task lists, strikethrough, autolinks). Raw HTML is not rendered. */
  children: string;
  /** Smaller type for drawers and cards. */
  compact?: boolean;
  className?: string;
}

const plugins = [remarkGfm];

/** Styled markdown (SPEC.md, MR bodies, handoff notes). Links open in a new tab. */
export function Markdown({ children, compact, className }: MarkdownProps) {
  return (
    <div className={cx(s.md, compact && s.compact, className)}>
      <ReactMarkdown
        remarkPlugins={plugins}
        components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" /> }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
