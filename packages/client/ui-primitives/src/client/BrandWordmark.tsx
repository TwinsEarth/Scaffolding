import type { IconProps } from './icons/props.ts'

/** Fixed brand artwork glyphs (aria-hidden wordmark); not translatable product copy. */
const WORDMARK_NAME = 'TwinsEarth'
const WORDMARK_SUFFIX = 'HARNESS'

/** Display options for the official brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading twins mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the TwinsEarth HARNESS wordmark.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading twins mark.
 * @returns the wordmark svg (aria-hidden decorative brand art).
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 190 : 156
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={includeMark ? '0 0 190 24' : '26 0 156 24'}
      fill="none"
      aria-hidden="true"
    >
      {includeMark && (
        <>
          <g stroke="#630C9E" strokeWidth="1.45">
            <circle cx="12" cy="12" r="9.4" />
            <circle cx="9.2" cy="12" r="5.2" />
            <circle cx="14.8" cy="12" r="5.2" />
          </g>
          <circle cx="12" cy="12" r="1.35" fill="#630C9E" />
        </>
      )}
      <text
        x="31"
        y="17.2"
        fill="currentColor"
        fontFamily="Montserrat, ui-sans-serif, sans-serif"
        fontSize="15"
        fontWeight="600"
        letterSpacing="-0.35"
      >
        {WORDMARK_NAME}
      </text>
      <text
        x="127"
        y="17"
        fill="currentColor"
        fontFamily="Montserrat, ui-sans-serif, sans-serif"
        fontSize="9"
        fontWeight="600"
        letterSpacing="1.45"
      >
        {WORDMARK_SUFFIX}
      </text>
    </svg>
  )
}
