"use client"

import * as React from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"

import { ChatImage, ChatVideo } from "@/components/chat-image"
import { isVideoPath } from "@/lib/browser-media"
import { FileTypeIcon } from "@/components/file-type-icon"
import { WidgetFrame, WidgetPlaceholder } from "@/components/widget-frame"
import { copyText } from "@/lib/clipboard"
import { looksLikeFilePath, parseFileHref } from "@/lib/file-href"
import { useOptionalFilesPanel } from "@/components/files-panel"
import { nodeLanguage, nodeText, type SyntaxNode } from "@/lib/code-text"
import { isFenceClosed } from "@/lib/widget-frame"
import { useWidgetHost } from "@/lib/widget-host"
import { streamingCut } from "@/lib/streaming-markdown"
import { isWidgetLanguage, parseWidgetFence } from "@ucch/protocol/plain"
import { PullRef } from "@/components/pull-ref"
import { EnvRefChip } from "@/components/env/env-ref"
import { ENV_HREF, remarkEnvRefs } from "@/lib/remark-env-refs"
import { PULL_HREF, remarkPullRefs } from "@/lib/remark-pull-refs"

/**
 * Model prose, rendered as the Markdown it is written in.
 *
 * Everything a model writes is Markdown whether or not anything renders it,
 * so the choice was never "plain text or Markdown" -- it was whether the
 * reader sees `### Budget` and `| a | b |` or the document those describe.
 *
 * **Raw HTML is not rendered, deliberately.** `react-markdown` ignores it
 * unless `rehype-raw` is added, and it is not added here: this is text from a
 * language model, quoting web pages, files and tool output, and any of those
 * can carry a `<script>` or an `<img onerror>`. Markdown's own syntax is the
 * whole vocabulary, which is enough for a chat and has no way to inject
 * anything. Link URLs go through the default transform as well, so
 * `javascript:` never survives to an `href`.
 *
 * The styles are written out per element rather than pulled from a typography
 * plugin: every one of them has to sit in a chat bubble at 14px and agree
 * with the app's own colour tokens, which a generic prose stylesheet sized
 * for an article does not.
 */
const REMARK_PLUGINS = [remarkGfm, remarkBreaks, remarkPullRefs, remarkEnvRefs]

const COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-5 mb-2 border-b pb-1 text-lg font-semibold first:mt-0">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-5 mb-2 border-b pb-1 text-base font-semibold first:mt-0">{children}</h2>
  ),
  h3: ({ children }) => <h3 className="mt-4 mb-1.5 text-sm font-semibold first:mt-0">{children}</h3>,
  h4: ({ children }) => (
    <h4 className="text-muted-foreground mt-3 mb-1 text-sm font-semibold first:mt-0">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="text-muted-foreground mt-3 mb-1 text-xs font-semibold first:mt-0">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="text-muted-foreground mt-3 mb-1 text-xs font-semibold first:mt-0">{children}</h6>
  ),

  p: ({ children }) => <p className="my-2 leading-relaxed first:mt-0 last:mb-0">{children}</p>,

  ul: ({ children }) => (
    <ul className="my-2 ml-5 list-disc space-y-1 first:mt-0 last:mb-0">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 ml-5 list-decimal space-y-1 first:mt-0 last:mb-0">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,

  a: ({ href, children }) => {
    // `#123` in prose: a pull request, with its card on hover.
    if (href?.startsWith(PULL_HREF)) return <PullRef number={Number(href.slice(PULL_HREF.length))} />
    if (href?.startsWith(ENV_HREF)) return <EnvRefChip name={href.slice(ENV_HREF.length)} />
    // A citation of a project file opens it here; it is not a URL.
    const file = parseFileHref(href)
    if (file) {
      return (
        <FileLink path={file.path} line={file.line}>
          {children}
        </FileLink>
      )
    }
    return (
      <a
        href={href}
        // Any other link in model output points somewhere else by
        // definition, and `noreferrer` keeps this app's URL -- which names
        // the project -- out of the other site's logs.
        target="_blank"
        rel="noreferrer noopener"
        className="text-ucch-active underline underline-offset-2"
      >
        {children}
      </a>
    )
  },

  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-muted-foreground">{children}</del>,

  hr: () => <hr className="border-border my-4" />,

  blockquote: ({ children }) => (
    <blockquote className="border-border text-muted-foreground my-2 border-l-2 pl-3">
      {children}
    </blockquote>
  ),

  /**
   * Inline code and fenced blocks arrive as the same element.
   *
   * A fenced block is a `<code>` inside a `<pre>`, and remark marks that with
   * a language class; anything without one is inline. Both are styled here
   * because `pre` below renders whatever this returns.
   */
  code: ({ className, children }) => {
    const fenced = /language-(\w+)/.exec(className ?? "")
    if (!fenced) {
      // A file name or path (`src/brand.ts`, `index.css`) is a reference to
      // the project, not a fragment of code: it gets its file's icon, so a
      // list of "where to change things" reads as a list of files.
      const text = typeof children === "string" ? children : null
      if (text && looksLikeFilePath(text)) {
        return (
          <code className="bg-muted inline-flex max-w-full items-center gap-1 rounded px-1 py-0.5 align-[-0.15em] font-mono text-[0.85em]">
            <FileTypeIcon name={text.split("/").at(-1)!} className="size-3.5" />
            <span className="truncate">{text}</span>
          </code>
        )
      }
      return (
        <code className="bg-muted rounded px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
      )
    }
    return <code className="font-mono text-xs">{children}</code>
  },

  pre: ({ children, node }) => {
    const syntax = node as SyntaxNode | undefined
    if (isWidgetLanguage(nodeLanguage(syntax))) {
      return <WidgetFence node={syntax}>{children}</WidgetFence>
    }
    return <CodeBlock node={syntax}>{children}</CodeBlock>
  },

  // GFM tables. The wrapper is what scrolls, so a wide table stays inside the
  // message rather than widening the column it sits in.
  table: ({ children }) => (
    <div className="my-2 w-full overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b">{children}</thead>,
  th: ({ children }) => (
    <th className="text-muted-foreground px-2 py-1 text-left font-medium whitespace-nowrap">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border-t px-2 py-1 align-top">{children}</td>,

  // GFM task lists: the boxes are a record of what the model planned, not a
  // control, so they stay disabled rather than pretending to be clickable.
  input: ({ checked, type }) =>
    type === "checkbox" ? (
      <input type="checkbox" checked={checked} readOnly className="mr-1.5 align-middle" />
    ) : null,

  img: ({ src, alt }) => {
    const source = typeof src === "string" ? src : ""
    return isVideoPath(source) ? <ChatVideo src={source} alt={alt ?? ""} /> : <ChatImage src={source} alt={alt ?? ""} />
  },
}

/**
 * A citation of a project file (`[agent.ts:42](apps/server/src/agent.ts:42)`,
 * the form every harness is taught): opens UCCH's file viewer at that line.
 * Outside a project view there is no viewer to open, so it is plain text.
 */
export function FileLink({
  path,
  line,
  children,
}: {
  path: string
  line: number | null
  children: React.ReactNode
}) {
  const panel = useOptionalFilesPanel()
  const label = line ? `${path}:${line}` : path
  if (!panel?.project) return <span title={label}>{children}</span>
  return (
    <button
      type="button"
      title={`Open ${label}`}
      onClick={() => panel.revealInFile(path, line ?? 1)}
      className="text-ucch-active cursor-pointer text-left underline underline-offset-2"
    >
      {children}
    </button>
  )
}

/**
 * A link's target as the page may use it: a project file citation as
 * written (react-markdown's default would read `README.md:3` as a URL
 * scheme and drop it), anything else through the default filter.
 */
function urlTransform(url: string): string {
  if (/^ucch-pull:\d+$/.test(url) || /^ucch-env:[\w.-]+$/.test(url)) return url
  return parseFileHref(url) ? url : defaultUrlTransform(url)
}

/**
 * Inside the part of an answer still being written: that part's source, so a
 * fence can tell whether its closing marker has arrived. Null in settled
 * Markdown. A ```widget fence still open there is half a page -- running it
 * would flash broken output and re-run the script on every token -- so it
 * shows as a placeholder until it closes.
 */
const StreamingTail = React.createContext<string | null>(null)

interface Positioned {
  position?: { start?: { offset?: number }; end?: { offset?: number } }
}

/** A ```widget fence (or an older ```html-render one), run as a widget. */
function WidgetFence({ children, node }: { children: React.ReactNode; node?: SyntaxNode }) {
  const tail = React.useContext(StreamingTail)
  const host = useWidgetHost()
  const source = nodeText(node)
  const position = (node as Positioned | undefined)?.position
  const closed = tail === null || isFenceClosed(tail, position?.start?.offset, position?.end?.offset)
  const parsed = React.useMemo(() => parseWidgetFence(source, { closed }), [source, closed])

  if (!host.enabled) return <CodeBlock node={node}>{children}</CodeBlock>
  if (parsed.status === "streaming") {
    return <WidgetPlaceholder title={parsed.title} loadingMessages={parsed.loadingMessages} />
  }
  if (parsed.status === "too_large") return <CodeBlock node={node}>{children}</CodeBlock>
  return <WidgetFrame widget={parsed} />
}

/**
 * A fenced block, with its language and a way to take it away.
 *
 * The button copies the source read off the syntax tree rather than anything
 * scraped from the DOM -- see `code-text.ts` -- so what lands on the
 * clipboard is exactly what was between the fences, including the trailing
 * newline and any leading whitespace the reader would otherwise have to
 * repair by hand.
 */
function CodeBlock({ children, node }: { children: React.ReactNode; node?: SyntaxNode }) {
  const [copied, setCopied] = React.useState(false)
  const [failed, setFailed] = React.useState(false)

  const language = nodeLanguage(node)
  const source = nodeText(node)

  React.useEffect(() => {
    if (!copied && !failed) return
    const timer = setTimeout(() => {
      setCopied(false)
      setFailed(false)
    }, 2000)
    return () => clearTimeout(timer)
  }, [copied, failed])

  return (
    <div className="group/code bg-muted/60 my-2 overflow-hidden rounded-md border">
      {/* A header bar rather than a button floating over the code: it cannot
          cover the first line, and it gives the language somewhere to sit. */}
      <div className="text-muted-foreground flex h-7 items-center gap-2 border-b px-2 text-[10px]">
        <span className="font-mono">{language ?? "text"}</span>
        <button
          type="button"
          onClick={() => {
            void copyText(source).then((ok) => (ok ? setCopied(true) : setFailed(true)))
          }}
          // Visible on a touch screen, where there is no hover to reveal it,
          // and on keyboard focus. Fades in with the block on a pointer.
          className="hover:text-foreground focus-visible:ring-ring ml-auto flex items-center gap-1 rounded px-1 py-0.5 opacity-100 outline-none focus-visible:ring-1 sm:opacity-0 sm:group-hover/code:opacity-100 sm:focus-visible:opacity-100"
        >
          {copied ? (
            <CheckIcon className="text-ucch-active size-3" />
          ) : (
            <CopyIcon className="size-3" />
          )}
          {copied ? "Copied" : failed ? "Blocked" : "Copy"}
        </button>
      </div>

      {/* Scrolls inside itself: a long line of code must not make the whole
          conversation scroll sideways. */}
      <pre className="max-h-64 overflow-auto p-3 text-xs @md:max-h-96">{children}</pre>
    </div>
  )
}

/**
 * Memoised on the text alone.
 *
 * Prose arrives a delta at a time and the whole message is reparsed on each
 * one; without this, every other message in the thread would reparse too,
 * every time any of them grew.
 */
export const Markdown = React.memo(function Markdown({
  children,
  className,
}: {
  children: string
  className?: string
}) {
  return (
    <div className={`text-sm break-words${className ? ` ${className}` : ""}`}>
      {/* GFM for tables, task lists and strikethrough, which models write
          constantly. Breaks because this is a chat: Markdown proper folds a
          single newline into a space, and a model laying out an address or a
          short list without blank lines between the items means those lines
          to stay where it put them. */}
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={COMPONENTS}
        urlTransform={urlTransform}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
})

/**
 * An answer still being written.
 *
 * `Markdown` parses its whole text, and an answer streaming in would be
 * parsed again, from the top, on every update: a long one costs more with
 * each token. Here it is cut where a finished block ends (`streamingCut`):
 * the part before goes through the memoised `Markdown` and is parsed again
 * only when the cut moves on, and only the tail is parsed each time. Once
 * the answer is done the message draws it with `Markdown` whole, as ever.
 */
export function StreamingMarkdown({ children, className }: { children: string; className?: string }) {
  const cut = streamingCut(children)
  // The same two children from the first token, so the tail is never
  // mounted afresh when the first cut appears; an empty prefix draws nothing.
  return (
    <div>
      <Markdown>{children.slice(0, cut)}</Markdown>
      <StreamingTail.Provider value={children.slice(cut)}>
        <Markdown className={className}>{children.slice(cut)}</Markdown>
      </StreamingTail.Provider>
    </div>
  )
}
