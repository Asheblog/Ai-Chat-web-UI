import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type TextStyle,
} from "react-native";

import { lightTap, successTap } from "../../native/haptics";
import type { AppTheme } from "../../theme/tokens";
import { radii, spacing } from "../../theme/tokens";
import { shouldAttachImageAuthHeader } from "../../utils/image-auth";
import { formatLatexToUnicode } from "./latex-pretty";
import { resolveSelectionColor } from "./TextSelectionModal";
import {
  isSafeLinkUrl,
  parseInlineSpans,
  parseMarkdownBlocks,
  tokenizeCode,
  type InlineSpan,
  type MarkdownBlock,
  type MarkdownListItem,
} from "./markdown-parser";

type RichMarkdownProps = {
  text: string;
  theme: AppTheme;
  isUser?: boolean;
  endpoint?: string;
  authToken?: string | null;
  onPreviewImage?: (uri: string) => void;
};

type ImageRenderContext = {
  endpoint?: string;
  authToken?: string | null;
  onPreviewImage?: (uri: string) => void;
};

const HORIZONTAL_BLOCK_SCROLL_PROPS = {
  alwaysBounceVertical: false,
  directionalLockEnabled: true,
  horizontal: true,
  nestedScrollEnabled: true,
  scrollsToTop: false,
  showsHorizontalScrollIndicator: true,
  showsVerticalScrollIndicator: false,
} as const;

function resolveMarkdownAssetUri(src: string, endpoint?: string): string {
  if (/^(https?:|data:|file:)/i.test(src) || !endpoint) {
    return src;
  }
  const cleanEndpoint = endpoint.replace(/\/+$/, "");
  const cleanSrc = src.startsWith("/") ? src : `/${src}`;
  return `${cleanEndpoint}${cleanSrc}`;
}

function endpointOrigin(endpoint?: string): string | null {
  const match = endpoint ? /^(https?:\/\/[^/?#]+)/i.exec(endpoint) : null;
  return match ? match[1] : null;
}

/** 只允许 http(s) 外链；站内根路径按服务器源补全，其它协议直接忽略。 */
function openMarkdownLink(url: string, endpoint?: string): void {
  if (!isSafeLinkUrl(url)) return;
  const target = /^https?:\/\//i.test(url) ? url : `${endpointOrigin(endpoint) ?? ""}${url}`;
  if (!/^https?:\/\//i.test(target)) return;
  void Linking.openURL(target).catch(() => {});
}

function estimateSpanDisplayLength(spans: InlineSpan[]): number {
  let width = 0;
  for (const span of spans) {
    if (span.type === "math") {
      const pretty = formatLatexToUnicode(span.text) || span.text;
      width += estimatePlainStringWidth(pretty) + 8;
    } else if (span.type === "code") {
      width += estimatePlainStringWidth(span.text) + 8;
    } else if (span.type === "image") {
      width += estimatePlainStringWidth(span.alt || "图片") + 12;
    } else if ("children" in span && span.children) {
      width += estimateSpanDisplayLength(span.children);
    } else {
      width += estimatePlainStringWidth(span.text);
    }
  }
  return width;
}

function estimatePlainStringWidth(text: string): number {
  let w = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    w += code > 0x2e80 ? 13.8 : 8.2;
  }
  return w;
}

export function computeTableColumnWidths(headers: string[], rows: string[][]): number[] {
  const colCount = Math.max(
    headers.length,
    ...rows.map((row) => row.length),
    1,
  );

  const widths: number[] = [];
  for (let c = 0; c < colCount; c += 1) {
    let maxTextWidth = estimateSpanDisplayLength(parseInlineSpans(headers[c] ?? ""));
    for (const row of rows) {
      const cell = row[c] ?? "";
      const cellWidth = estimateSpanDisplayLength(parseInlineSpans(cell));
      if (cellWidth > maxTextWidth) {
        maxTextWidth = cellWidth;
      }
    }
    const clamped = Math.min(240, Math.max(76, Math.ceil(maxTextWidth + 24)));
    widths.push(clamped);
  }
  return widths;
}

export function RichMarkdown({
  text,
  theme,
  isUser = false,
  endpoint,
  authToken,
  onPreviewImage,
}: RichMarkdownProps) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  const imageCtx = useMemo<ImageRenderContext>(
    () => ({ endpoint, authToken, onPreviewImage }),
    [authToken, endpoint, onPreviewImage],
  );
  // 选中底色由平台决定（iOS 用品牌主色，Android 用半透明块），在根节点算一次即可下传。
  const selectionColor = resolveSelectionColor(theme);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <View style={styles.root}>
      {blocks.map((block, index) => (
        <MarkdownBlockView
          key={`${block.type}-${index}`}
          block={block}
          imageCtx={imageCtx}
          isUser={isUser}
          selectionColor={selectionColor}
          theme={theme}
        />
      ))}
    </View>
  );
}

function MarkdownBlockView({
  block,
  theme,
  isUser,
  imageCtx,
  selectionColor,
}: {
  block: MarkdownBlock;
  theme: AppTheme;
  isUser: boolean;
  imageCtx: ImageRenderContext;
  selectionColor: string;
}) {
  if (block.type === "divider") {
    return <View style={[styles.divider, { backgroundColor: theme.border }]} />;
  }

  if (block.type === "heading") {
    const sizeMap = { 1: 20, 2: 18, 3: 16, 4: 15, 5: 14, 6: 13.5 } as const;
    return (
      <Text
        selectable
        selectionColor={selectionColor}
        style={[
          styles.heading,
          {
            color: theme.foreground,
            fontSize: sizeMap[block.level],
            lineHeight: sizeMap[block.level] + 7,
          },
        ]}
      >
        {renderSpans(block.spans, theme, imageCtx.endpoint)}
      </Text>
    );
  }

  if (block.type === "blockquote") {
    return (
      <View
        style={[
          styles.blockquote,
          {
            backgroundColor: theme.surfaceSubtle,
            borderLeftColor: theme.primary,
          },
        ]}
      >
        {block.lines.map((lineSpans, idx) => (
          <SpansOrMediaBlock
            key={idx}
            imageCtx={imageCtx}
            selectionColor={selectionColor}
            spans={lineSpans}
            textStyle={[styles.quoteText, { color: theme.mutedForeground }]}
            theme={theme}
          />
        ))}
      </View>
    );
  }

  if (block.type === "list") {
    const listItems: MarkdownListItem[] =
      block.listItems ??
      block.items.map((spans, idx) => ({
        spans,
        indent: 0,
        ordered: block.ordered,
        marker: block.ordered ? `${idx + 1}.` : "•",
      }));

    return (
      <View style={styles.list}>
        {listItems.map((item, idx) => {
          const indentPx = Math.min(item.indent, 4) * 16;
          const bulletChar = item.ordered
            ? item.marker ?? `${idx + 1}.`
            : item.indent === 0
              ? "•"
              : item.indent === 1
                ? "◦"
                : "▪";

          return (
            <View key={idx} style={[styles.listRow, indentPx > 0 ? { paddingLeft: indentPx } : null]}>
              {typeof item.checked === "boolean" ? (
                <View style={styles.taskBoxWrap}>
                  <MaterialCommunityIcons
                    color={item.checked ? theme.primary : theme.tertiaryForeground}
                    name={item.checked ? "checkbox-marked" : "checkbox-blank-outline"}
                    size={16}
                  />
                </View>
              ) : (
                <Text style={[styles.listBullet, { color: theme.signalText }]}>
                  {bulletChar}
                </Text>
              )}
              <View style={styles.listItemBody}>
                <SpansOrMediaBlock
                  imageCtx={imageCtx}
                  selectionColor={selectionColor}
                  spans={item.spans}
                  textStyle={[
                    styles.paragraph,
                    styles.listItemText,
                    { color: theme.foreground },
                    item.checked ? { textDecorationLine: "line-through", color: theme.mutedForeground } : null,
                  ]}
                  theme={theme}
                />
              </View>
            </View>
          );
        })}
      </View>
    );
  }

  if (block.type === "code") {
    return (
      <CodeBlockCard
        code={block.code}
        language={block.language}
        selectionColor={selectionColor}
        theme={theme}
      />
    );
  }

  if (block.type === "math") {
    return <MathBlockCard latex={block.latex} selectionColor={selectionColor} theme={theme} />;
  }

  if (block.type === "table") {
    return (
      <MarkdownTableView
        endpoint={imageCtx.endpoint}
        headers={block.headers}
        rows={block.rows}
        selectionColor={selectionColor}
        theme={theme}
      />
    );
  }

  return (
    <SpansOrMediaBlock
      imageCtx={imageCtx}
      selectionColor={selectionColor}
      spans={block.spans}
      textStyle={[styles.paragraph, { color: isUser ? theme.foreground : theme.foreground }]}
      theme={theme}
    />
  );
}

function MarkdownTableView({
  headers,
  rows,
  theme,
  endpoint,
  selectionColor,
}: {
  headers: string[];
  rows: string[][];
  theme: AppTheme;
  endpoint?: string;
  selectionColor: string;
}) {
  const colWidths = useMemo(() => computeTableColumnWidths(headers, rows), [headers, rows]);
  const parsedHeaders = useMemo(
    () => headers.map((header) => parseInlineSpans(header)),
    [headers],
  );
  const parsedRows = useMemo(
    () => rows.map((row) => colWidths.map((_, cIdx) => parseInlineSpans(row[cIdx] ?? ""))),
    [colWidths, rows],
  );

  return (
    <ScrollView
      {...HORIZONTAL_BLOCK_SCROLL_PROPS}
      nativeID={Platform.OS === "android" ? "aichat-markdown-table-scroll" : undefined}
      overScrollMode="never"
      style={[styles.tableScroll, { borderColor: theme.border, backgroundColor: theme.surface }]}
    >
      <View>
        <View
          style={[
            styles.tableRow,
            { backgroundColor: theme.surfaceSubtle, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border },
          ]}
        >
          {colWidths.map((colWidth, hIdx) => (
            <View
              key={hIdx}
              style={[
                styles.tableCell,
                { width: colWidth },
                hIdx > 0 ? { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: theme.border } : null,
              ]}
            >
              <Text
                selectable
                selectionColor={selectionColor}
                style={[styles.tableHeaderText, { color: theme.foreground }]}
              >
                {renderSpans(parsedHeaders[hIdx] ?? [{ type: "text", text: "" }], theme, endpoint)}
              </Text>
            </View>
          ))}
        </View>
        {parsedRows.map((rowSpans, rIdx) => (
          <View
            key={rIdx}
            style={[
              styles.tableRow,
              rIdx % 2 === 1 ? { backgroundColor: theme.backgroundAlt } : null,
              rIdx < parsedRows.length - 1
                ? { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }
                : null,
            ]}
          >
            {colWidths.map((colWidth, cIdx) => (
              <View
                key={cIdx}
                style={[
                  styles.tableCell,
                  { width: colWidth },
                  cIdx > 0 ? { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: theme.border } : null,
                ]}
              >
                <Text
                  selectable
                  selectionColor={selectionColor}
                  style={[styles.tableCellText, { color: theme.mutedForeground }]}
                >
                  {renderSpans(rowSpans[cIdx] ?? [{ type: "text", text: "" }], theme, endpoint)}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function CodeBlockCard({
  code,
  language,
  theme,
  selectionColor,
}: {
  code: string;
  language: string;
  theme: AppTheme;
  selectionColor: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const tokens = useMemo(() => tokenizeCode(code, language), [code, language]);

  const handleCopy = async () => {
    await Clipboard.setStringAsync(code);
    await successTap();
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  return (
    <View
      style={[
        styles.codeBlock,
        { backgroundColor: theme.codeBackground, borderColor: theme.border },
      ]}
    >
      <View
        style={[
          styles.codeHeader,
          { backgroundColor: theme.codeHeader, borderBottomColor: theme.border },
        ]}
      >
        <Text style={[styles.codeLang, { color: theme.tertiaryForeground }]}>
          {language || "code"}
        </Text>
        <Pressable
          accessibilityLabel={copied ? "已复制代码" : "复制代码"}
          accessibilityRole="button"
          hitSlop={8}
          onPress={handleCopy}
          style={styles.headerActionBtn}
        >
          <Text style={[styles.codeCopy, { color: copied ? theme.success : theme.signalText }]}>
            {copied ? "已复制" : "复制代码"}
          </Text>
        </Pressable>
      </View>
      <ScrollView
        {...HORIZONTAL_BLOCK_SCROLL_PROPS}
        contentContainerStyle={styles.codeScroll}
      >
        <Text selectable selectionColor={selectionColor} style={[styles.codeBody, { color: theme.foreground }]}>
          {tokens.map((tok, idx) => {
            if (tok.kind === "plain") return tok.text;
            const color =
              tok.kind === "comment"
                ? theme.tertiaryForeground
                : tok.kind === "string"
                  ? theme.success
                  : tok.kind === "number"
                    ? theme.warning
                    : theme.signalText;
            return (
              <Text
                key={idx}
                style={[
                  { color },
                  tok.kind === "keyword" ? styles.codeKeyword : null,
                  tok.kind === "comment" ? styles.italic : null,
                ]}
              >
                {tok.text}
              </Text>
            );
          })}
        </Text>
      </ScrollView>
    </View>
  );
}

function MathBlockCard({
  latex,
  theme,
  selectionColor,
}: {
  latex: string;
  theme: AppTheme;
  selectionColor: string;
}) {
  const [copied, setCopied] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const formatted = useMemo(() => formatLatexToUnicode(latex), [latex]);
  const displayText = showSource ? latex : formatted || latex;

  const handleCopy = async () => {
    await Clipboard.setStringAsync(latex);
    await lightTap();
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <View
      style={[
        styles.mathCard,
        { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
      ]}
    >
      <View style={styles.mathHeader}>
        <Text style={[styles.mathLabel, { color: theme.signalText }]}>LaTeX 公式</Text>
        <View style={styles.mathActions}>
          <Pressable
            accessibilityLabel="切换公式源码或渲染视图"
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              void lightTap();
              setShowSource((prev) => !prev);
            }}
            style={[
              styles.mathModeChip,
              {
                backgroundColor: showSource ? theme.primarySurface : theme.surface,
                borderColor: theme.border,
              },
            ]}
          >
            <Text style={[styles.mathModeText, { color: theme.mutedForeground }]}>
              <Text style={!showSource ? [styles.bold, { color: theme.signalText }] : undefined}>
                渲染
              </Text>
              {" / "}
              <Text style={showSource ? [styles.bold, { color: theme.signalText }] : undefined}>
                源码
              </Text>
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={copied ? "已复制公式" : "复制公式"}
            accessibilityRole="button"
            hitSlop={8}
            onPress={handleCopy}
            style={styles.headerActionBtn}
          >
            <Text style={[styles.codeCopy, { color: copied ? theme.success : theme.signalText }]}>
              {copied ? "已复制" : "复制公式"}
            </Text>
          </Pressable>
        </View>
      </View>
      <ScrollView
        {...HORIZONTAL_BLOCK_SCROLL_PROPS}
        contentContainerStyle={styles.mathScrollContent}
      >
        <Text
          selectable
          selectionColor={selectionColor}
          style={[
            showSource ? styles.mathSourceBody : styles.mathBody,
            { color: theme.foreground },
          ]}
        >
          {displayText}
        </Text>
      </ScrollView>
    </View>
  );
}

function SpansOrMediaBlock({
  spans,
  theme,
  textStyle,
  imageCtx,
  selectionColor,
}: {
  spans: InlineSpan[];
  theme: AppTheme;
  textStyle: TextStyle | Array<TextStyle | null | undefined>;
  imageCtx: ImageRenderContext;
  selectionColor: string;
}) {
  const hasImage = spans.some((span) => span.type === "image");
  if (!hasImage) {
    return (
      <Text selectable selectionColor={selectionColor} style={textStyle}>
        {renderSpans(spans, theme, imageCtx.endpoint)}
      </Text>
    );
  }

  const segments: Array<{ kind: "text"; spans: InlineSpan[] } | { kind: "image"; alt: string; url: string }> = [];
  let textBuffer: InlineSpan[] = [];

  for (const span of spans) {
    if (span.type === "image") {
      if (textBuffer.length > 0) {
        segments.push({ kind: "text", spans: textBuffer });
        textBuffer = [];
      }
      segments.push({ kind: "image", alt: span.alt, url: span.url });
    } else {
      textBuffer.push(span);
    }
  }
  if (textBuffer.length > 0) {
    segments.push({ kind: "text", spans: textBuffer });
  }

  return (
    <View style={styles.mediaParagraph}>
      {segments.map((segment, idx) =>
        segment.kind === "text" ? (
          <Text key={idx} selectable selectionColor={selectionColor} style={textStyle}>
            {renderSpans(segment.spans, theme, imageCtx.endpoint)}
          </Text>
        ) : (
          <InlineMarkdownImage
            key={idx}
            alt={segment.alt}
            authToken={imageCtx.authToken}
            endpoint={imageCtx.endpoint}
            onPreviewImage={imageCtx.onPreviewImage}
            theme={theme}
            url={segment.url}
          />
        ),
      )}
    </View>
  );
}

function InlineMarkdownImage({
  url,
  alt,
  theme,
  endpoint,
  authToken,
  onPreviewImage,
}: {
  url: string;
  alt: string;
  theme: AppTheme;
  endpoint?: string;
  authToken?: string | null;
  onPreviewImage?: (uri: string) => void;
}) {
  const [errored, setErrored] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(16 / 10);
  const resolvedUri = resolveMarkdownAssetUri(url, endpoint);
  const headers =
    authToken && shouldAttachImageAuthHeader(resolvedUri, endpoint)
      ? { Authorization: `Bearer ${authToken}` }
      : undefined;

  if (errored) {
    return (
      <Pressable
        onPress={() => {
          void Linking.openURL(resolvedUri).catch(() => {});
        }}
        style={[
          styles.inlineImageFallback,
          { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
        ]}
      >
        <MaterialCommunityIcons color={theme.tertiaryForeground} name="image-broken-variant" size={18} />
        <Text numberOfLines={2} style={[styles.inlineImageAlt, { color: theme.mutedForeground }]}>
          {alt || resolvedUri}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={() => {
        if (onPreviewImage) {
          onPreviewImage(resolvedUri);
        } else {
          void Linking.openURL(resolvedUri).catch(() => {});
        }
      }}
      style={[
        styles.inlineImageCard,
        { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
      ]}
    >
      <Image
        onError={() => setErrored(true)}
        onLoad={(e) => {
          const w = e.nativeEvent?.source?.width;
          const h = e.nativeEvent?.source?.height;
          if (w && h && w > 0 && h > 0) {
            setAspectRatio(Math.min(2.4, Math.max(0.55, w / h)));
          }
        }}
        resizeMode="contain"
        source={headers ? { uri: resolvedUri, headers } : { uri: resolvedUri }}
        style={[styles.inlineImage, { aspectRatio }]}
      />
      {alt ? (
        <Text numberOfLines={2} style={[styles.inlineImageCaption, { color: theme.tertiaryForeground }]}>
          {alt}
        </Text>
      ) : null}
    </Pressable>
  );
}

function renderSpans(spans: InlineSpan[], theme: AppTheme, endpoint?: string): ReactNode {
  return spans.map((span, index) => {
    if (span.type === "bold") {
      return (
        <Text key={index} style={styles.bold}>
          {span.children ? renderSpans(span.children, theme, endpoint) : span.text}
        </Text>
      );
    }
    if (span.type === "italic") {
      return (
        <Text key={index} style={styles.italic}>
          {span.children ? renderSpans(span.children, theme, endpoint) : span.text}
        </Text>
      );
    }
    if (span.type === "strike") {
      return (
        <Text key={index} style={styles.strike}>
          {span.children ? renderSpans(span.children, theme, endpoint) : span.text}
        </Text>
      );
    }
    if (span.type === "code") {
      return (
        <Text
          key={index}
          style={[
            styles.inlineCode,
            { backgroundColor: theme.codeBackground, color: theme.signalText },
          ]}
        >
          {` ${span.text} `}
        </Text>
      );
    }
    if (span.type === "math") {
      const pretty = formatLatexToUnicode(span.text) || span.text;
      return (
        <Text
          key={index}
          style={[
            styles.inlineMath,
            { backgroundColor: theme.primarySurface, color: theme.signalText },
          ]}
        >
          {` ${pretty} `}
        </Text>
      );
    }
    if (span.type === "link") {
      return (
        <Text
          key={index}
          onPress={() => {
            openMarkdownLink(span.url, endpoint);
          }}
          style={[styles.link, { color: theme.signalText }]}
        >
          {span.children ? renderSpans(span.children, theme, endpoint) : span.text}
        </Text>
      );
    }
    if (span.type === "image") {
      return span.alt ? <Fragment key={index}>{span.alt}</Fragment> : null;
    }
    return <Fragment key={index}>{span.text}</Fragment>;
  });
}

const styles = StyleSheet.create({
  root: {
    rowGap: 10,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  heading: {
    fontWeight: "700",
    marginTop: 2,
  },
  paragraph: {
    fontSize: 15,
    lineHeight: 23,
  },
  mediaParagraph: {
    rowGap: 8,
  },
  blockquote: {
    borderLeftWidth: 3,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    rowGap: 4,
  },
  quoteText: {
    fontSize: 14,
    lineHeight: 21,
  },
  list: {
    rowGap: 6,
  },
  listRow: {
    alignItems: "flex-start",
    columnGap: 8,
    flexDirection: "row",
  },
  listBullet: {
    fontSize: 14,
    fontWeight: "700",
    lineHeight: 23,
    minWidth: 16,
  },
  taskBoxWrap: {
    alignItems: "center",
    height: 23,
    justifyContent: "center",
    minWidth: 18,
  },
  listItemBody: {
    flex: 1,
  },
  listItemText: {
    flexShrink: 1,
  },
  bold: {
    fontWeight: "700",
  },
  italic: {
    fontStyle: "italic",
  },
  strike: {
    textDecorationLine: "line-through",
  },
  inlineCode: {
    borderRadius: 5,
    fontFamily: "monospace",
    fontSize: 13,
  },
  inlineMath: {
    borderRadius: 5,
    fontSize: 14,
    fontWeight: "500",
  },
  link: {
    textDecorationLine: "underline",
  },
  codeBlock: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  codeHeader: {
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  codeLang: {
    fontFamily: "monospace",
    fontSize: 11,
    fontWeight: "600",
  },
  headerActionBtn: {
    justifyContent: "center",
    minHeight: 28,
    paddingHorizontal: 6,
  },
  codeCopy: {
    fontSize: 12,
    fontWeight: "600",
  },
  codeScroll: {
    padding: spacing.md,
  },
  codeBody: {
    fontFamily: "monospace",
    fontSize: 12.5,
    lineHeight: 19,
  },
  codeKeyword: {
    fontWeight: "600",
  },
  mathCard: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    rowGap: 6,
  },
  mathHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  mathLabel: {
    fontSize: 11,
    fontWeight: "700",
  },
  mathActions: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
  },
  mathModeChip: {
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  mathModeText: {
    fontSize: 11,
  },
  mathScrollContent: {
    paddingBottom: 4,
    paddingVertical: 2,
  },
  mathBody: {
    fontSize: 15.5,
    lineHeight: 23,
  },
  mathSourceBody: {
    fontFamily: "monospace",
    fontSize: 13,
    lineHeight: 20,
  },
  tableScroll: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tableRow: {
    flexDirection: "row",
  },
  tableCell: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  tableHeaderText: {
    fontSize: 13,
    fontWeight: "700",
    lineHeight: 19,
  },
  tableCellText: {
    fontSize: 13,
    lineHeight: 19,
  },
  inlineImageCard: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  inlineImage: {
    maxHeight: 320,
    width: "100%",
  },
  inlineImageCaption: {
    fontSize: 11,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
  },
  inlineImageFallback: {
    alignItems: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    padding: spacing.sm,
  },
  inlineImageAlt: {
    flex: 1,
    fontSize: 12,
  },
});
