const paths = {
  cloche: 'M2 18h20M4 15a8 8 0 0 1 16 0H4ZM12 7V4m-1 0h2M5 21h14',
  Orders: 'M6 3h12v18l-3-2-3 2-3-2-3 2V3ZM9 8h6m-6 4h4',
  Settings:
    'M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm6 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
  Assistant: 'M10 3q0 8 8 8-8 0-8 9 0-9-8-9 8 0 8-8ZM19 2v5m-2.5-2.5h5M19 15v6m-3-3h6',
  chevron: 'm6 9 6 6 6-6',
  refresh: 'M20 10a8 8 0 1 0-1 6M20 4v6h-6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  key: 'M14 14a6 6 0 1 0-4-4l-7 7v4h4v-3h3v-3l2-2M16 8h.1',
  clock: 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
}

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}
