import { useMemo } from "react";

/**
 * `next/navigation` 的桌面端最小实现：桌面端只有「设置」一个视图，
 * 路由相关调用保持可调用但无副作用，避免 Web 设置页出现运行期崩溃。
 */
export function useRouter() {
  return useMemo(
    () => ({
      push: (_href: string) => {},
      replace: (_href: string) => {},
      back: () => {},
      forward: () => {},
      refresh: () => {},
      prefetch: (_href: string) => {},
    }),
    [],
  );
}

export function usePathname(): string {
  return "/main/settings";
}

export function useSearchParams(): URLSearchParams {
  return useMemo(() => new URLSearchParams(), []);
}

export function useParams<T = Record<string, string>>(): T {
  return useMemo(() => ({} as T), []);
}

export function useSelectedLayoutSegments(): string[] {
  return useMemo(() => [], []);
}

export const redirect = (_href: string) => {};
export const notFound = () => {};
