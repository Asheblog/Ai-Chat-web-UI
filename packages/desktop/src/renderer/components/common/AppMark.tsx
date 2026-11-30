export function AppMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      height={size}
      viewBox="0 0 1024 1024"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x="64" y="64" width="896" height="896" rx="206" fill="#14161A" />
      <path
        d="M346 252 H678 A134 134 0 0 1 812 386 V554 A134 134 0 0 1 678 688 H470 L346 806 V688 A134 134 0 0 1 212 554 V386 A134 134 0 0 1 346 252 Z"
        fill="#FFFFFF"
      />
      <path
        d="M512 320 Q546 434 662 470 Q546 506 512 620 Q478 506 362 470 Q478 434 512 320 Z"
        fill="#0F766E"
      />
    </svg>
  );
}
