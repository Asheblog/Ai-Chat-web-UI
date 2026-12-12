import { forwardRef, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { openExternalUrl } from "../../components/common/native-helpers";
import { getDesktopWebSettingsRuntime } from "../runtime-context";

type NextLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string;
  children?: ReactNode;
  prefetch?: boolean;
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  passHref?: boolean;
  legacyBehavior?: boolean;
};

function isExternal(href: string): boolean {
  return /^https?:\/\//i.test(href) || href.startsWith("//");
}

/**
 * `next/link` 的桌面端实现。
 *
 * 设置页里只有两处站内跳转（查看任务追踪 / 运行日志），其余都是外链。
 * 站内跳转改为在设置导航树内切换叶子，外链交给系统浏览器。
 */
const NextLink = forwardRef<HTMLAnchorElement, NextLinkProps>(function NextLink(
  {
    href,
    children,
    onClick,
    prefetch: _prefetch,
    replace: _replace,
    scroll: _scroll,
    shallow: _shallow,
    passHref: _passHref,
    legacyBehavior: _legacyBehavior,
    ...rest
  },
  ref,
) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;

    if (isExternal(href)) {
      event.preventDefault();
      void openExternalUrl(href);
      return;
    }

    const runtime = getDesktopWebSettingsRuntime();
    if (href.startsWith("/main/logs/task-trace")) {
      event.preventDefault();
      runtime.onNavigateSettingsLeaf?.("logs-audit", { auditTab: "task-trace" });
      return;
    }
    if (href.startsWith("/main/logs/system")) {
      event.preventDefault();
      runtime.onNavigateSettingsLeaf?.("logs-audit", { auditTab: "system-logs" });
      return;
    }
    // 其余站内路由在桌面端没有对应页面，阻止默认跳转即可。
    if (href.startsWith("/")) {
      event.preventDefault();
    }
  };

  return (
    <a ref={ref} href={href} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
});

export default NextLink;
