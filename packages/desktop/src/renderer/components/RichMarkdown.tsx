import {
  defaultRemarkMathOptions,
  encodeLatexPlaceholders,
  remarkKatexTokenizer,
} from "@aichat/shared/latex-normalizer";
import "katex/contrib/mhchem";
import { Check, Copy } from "lucide-react";
import { Children, isValidElement, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { isSafeExternalUrl } from "../domain/cot-timeline-model";
import { copyTextToClipboard, openExternalUrl } from "./common/native-helpers";

/**
 * Only run `encodeLatexPlaceholders` outside fenced code blocks and inline code spans
 * so shell variables (`$PATH`) or literal `$$` inside code blocks stay verbatim.
 */
function encodeLatexOutsideCode(markdown: string): string {
  if (!markdown) return "";
  const codePattern = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
  let result = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null = codePattern.exec(markdown);
  while (match !== null) {
    if (match.index > lastIndex) {
      result += encodeLatexPlaceholders(markdown.slice(lastIndex, match.index));
    }
    result += match[0];
    lastIndex = match.index + match[0].length;
    match = codePattern.exec(markdown);
  }
  if (lastIndex < markdown.length) {
    result += encodeLatexPlaceholders(markdown.slice(lastIndex));
  }
  return result;
}

function extractReactText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractReactText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractReactText(node.props.children);
  }
  return "";
}

function extractLanguage(children: ReactNode): string {
  const items = Children.toArray(children);
  for (const child of items) {
    if (isValidElement<{ className?: string }>(child)) {
      const cls = child.props.className ?? "";
      const match = /language-([\w+-]+)/i.exec(cls);
      if (match) return match[1];
    }
  }
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const codeText = useMemo(() => extractReactText(children).replace(/\n$/, ""), [children]);
  const language = useMemo(() => extractLanguage(children), [children]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(codeText);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{language || "code"}</span>
        <button
          aria-label={copied ? "已复制代码" : "复制代码"}
          className="md-code-copy"
          onClick={() => void handleCopy()}
          type="button"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export function RichMarkdown({
  text,
  resolveMediaUrl,
  onPreviewImage,
}: {
  text: string;
  resolveMediaUrl?: (rawUrl: string) => string;
  onPreviewImage?: (uri: string) => void;
}) {
  const prepared = useMemo(() => encodeLatexOutsideCode(text), [text]);

  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
      table: ({ children }) => (
        <div className="md-table-wrap">
          <table>{children}</table>
        </div>
      ),
      a: ({ href, children }) => {
        if (!href || !isSafeExternalUrl(href)) {
          return <span>{children}</span>;
        }
        return (
          <a
            href={href}
            onClick={(event) => {
              event.preventDefault();
              void openExternalUrl(href);
            }}
            rel="noopener noreferrer"
            target="_blank"
          >
            {children}
          </a>
        );
      },
      img: ({ src, alt }) => {
        if (!src) return null;
        const resolved = resolveMediaUrl ? resolveMediaUrl(src) : src;
        if (!resolved) return null;
        const image = (
          <img
            alt={alt ?? "Markdown image"}
            className="md-inline-img"
            loading="lazy"
            src={resolved}
          />
        );
        if (!onPreviewImage) return image;
        return (
          <button
            aria-label={alt ? `预览图片：${alt}` : "预览图片"}
            className="md-image-btn"
            onClick={(event) => {
              event.stopPropagation();
              onPreviewImage(resolved);
            }}
            type="button"
          >
            {image}
          </button>
        );
      },
    }),
    [onPreviewImage, resolveMediaUrl],
  );

  return (
    <div className="md-body">
      <ReactMarkdown
        components={components}
        rehypePlugins={[
          [rehypeKatex, { strict: false }],
          [rehypeHighlight, { detect: true, ignoreMissing: true }],
        ]}
        remarkPlugins={[
          remarkKatexTokenizer as never,
          [remarkMath, defaultRemarkMathOptions],
          remarkGfm,
        ]}
      >
        {prepared}
      </ReactMarkdown>
    </div>
  );
}
