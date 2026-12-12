import { Suspense, lazy, type ComponentType, type ReactNode } from "react";

type DynamicOptions = {
  loading?: () => ReactNode;
  ssr?: boolean;
};

type Loader<P> = () => Promise<ComponentType<P> | { default: ComponentType<P> }>;

/**
 * `next/dynamic` 在桌面端的最小实现：懒加载 + Suspense 占位。
 * Web 设置页大量使用它做代码分割，这里保持行为一致即可。
 */
export default function dynamic<P = Record<string, never>>(
  loader: Loader<P>,
  options?: DynamicOptions,
): ComponentType<P> {
  const Lazy = lazy(async () => {
    const loaded = await loader();
    if (loaded && typeof loaded === "object" && "default" in loaded) {
      return loaded as { default: ComponentType<P> };
    }
    return { default: loaded as ComponentType<P> };
  });

  function DynamicComponent(props: P) {
    const fallback = options?.loading ? options.loading() : null;
    const Component = Lazy as unknown as ComponentType<Record<string, unknown>>;
    return (
      <Suspense fallback={fallback ?? null}>
        <Component {...(props as unknown as Record<string, unknown>)} />
      </Suspense>
    );
  }

  return DynamicComponent;
}
