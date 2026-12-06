import { styled } from '@linaria/react'
import { ChevronDown } from 'lucide-react'
import { useEffect, useId, useState, type CSSProperties } from 'react'
import { formatCurrency } from '../features/wallet/format'
import type { WalletAsset } from '../features/wallet/types'

const Section = styled.section`
  width: 100%;
  border-top: 1px solid #191919;
  border-bottom: 1px solid #191919;
`

const Disclosure = styled.button`
  width: 100%;
  height: 54px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0;
  border: 0;
  color: var(--text-secondary);
  background: #000;
  transition: color 180ms ease;

  &:hover,
  &[aria-expanded='true'] {
    color: rgb(255 255 255 / 72%);
  }

  &:focus-visible {
    outline: 1px solid var(--chart-accent);
    outline-offset: -1px;
  }
`

const DisclosureLabel = styled.span`
  font-size: 14px;
  font-weight: 530;
  letter-spacing: 2.3px;
  text-transform: uppercase;
`

const DisclosureIcon = styled.span`
  display: grid;
  place-items: center;
  transition: transform 200ms ease;

  &[data-expanded='true'] {
    transform: rotate(180deg);
  }
`

const Collapse = styled.div`
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 220ms cubic-bezier(0.2, 0.8, 0.2, 1),
    opacity 160ms ease;

  &[data-expanded='true'] {
    grid-template-rows: 1fr;
    opacity: 1;
  }
`

const CollapseInner = styled.div`
  min-height: 0;
  overflow: hidden;
`

const ChartContent = styled.div`
  padding: 2px 0 18px;
`

const Header = styled.div`
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 16px;
`

const LabelGroup = styled.div`
  display: grid;
  gap: 6px;
`

const Eyebrow = styled.span`
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 590;
  letter-spacing: 0.1em;
  text-transform: uppercase;
`

const Price = styled.span`
  color: #ededed;
  font-size: 21px;
  font-weight: 570;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.025em;
`

const Change = styled.span`
  padding: 4px 8px;
  border: 1px solid rgb(0 173 58 / 40%);
  border-radius: 8px;
  color: #00ad3a;
  background: #000;
  font-size: 12px;
  font-weight: 580;
  font-variant-numeric: tabular-nums;

  &[data-negative='true'] {
    border-color: rgb(241 51 66 / 40%);
    color: #f13342;
  }
`

const Chart = styled.svg`
  width: 100%;
  height: 112px;
  display: block;
  overflow: visible;

  .chart-line {
    stroke-dasharray: 1;
    stroke-dashoffset: 1;
    animation: chart-draw 650ms cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
  }

  .chart-area {
    opacity: 0;
    animation: chart-area-in 500ms ease 180ms forwards;
  }

  @keyframes chart-draw {
    to {
      stroke-dashoffset: 0;
    }
  }

  @keyframes chart-area-in {
    to {
      opacity: 1;
    }
  }
`

function createChartPaths(
  values: number[],
  minimumVisibleRange = 0.01
): { line: string; area: string } {
  const width = 920
  const height = 140
  const topPadding = 8
  const bottomPadding = 10
  const minimum = Math.min(...values)
  const maximum = Math.max(...values)
  const midpoint = (minimum + maximum) / 2
  const range = Math.max(maximum - minimum, minimumVisibleRange)
  const visibleMinimum = midpoint - range / 2

  const points = values.map((value, index) => {
    const x = (index / Math.max(values.length - 1, 1)) * width
    const y =
      topPadding +
      (1 - (value - visibleMinimum) / range) * (height - topPadding - bottomPadding)
    return [x, y] as const
  })

  const line = points
    .map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(' ')
  const area = `${line} L ${width} ${height} L 0 ${height} Z`

  return { line, area }
}

export function PriceChart({ asset }: { asset: WalletAsset }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const gradientId = `chart-fill-${useId().replaceAll(':', '')}`
  const chartId = `price-chart-${asset.id}`
  const hasChart = asset.chart.length > 1
  const { line, area } = hasChart
    ? createChartPaths(
        asset.chart,
        asset.price < 2 ? Math.max(asset.price * 0.02, 0.0001) : 0.01
      )
    : { line: '', area: '' }
  const style = { '--chart-accent': asset.accent } as CSSProperties

  useEffect(() => {
    setExpanded(false)
  }, [asset.id])

  return (
    <Section style={style}>
      <Disclosure
        type="button"
        aria-expanded={expanded}
        aria-controls={chartId}
        onClick={() => setExpanded((current) => !current)}
      >
        <DisclosureLabel>Price Chart</DisclosureLabel>
        <DisclosureIcon data-expanded={expanded}>
          <ChevronDown size={16} strokeWidth={1.7} />
        </DisclosureIcon>
      </Disclosure>

      <Collapse id={chartId} data-expanded={expanded} aria-hidden={!expanded}>
        <CollapseInner>
          <ChartContent>
            <Header>
              <LabelGroup>
                <Eyebrow>Current price</Eyebrow>
                <Price>{formatCurrency(asset.price, asset.price < 2 ? 4 : 2)}</Price>
              </LabelGroup>
              <Change data-negative={asset.dayChange < 0}>
                {asset.dayChange > 0 ? '+' : ''}
                {asset.dayChange.toFixed(2)}% today
              </Change>
            </Header>

            {hasChart ? (
              <Chart
                key={asset.id}
                viewBox="0 0 920 140"
                preserveAspectRatio="none"
                role="img"
                aria-label={`${asset.name} price chart`}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor={asset.accent} stopOpacity=".22" />
                    <stop offset="1" stopColor={asset.accent} stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path d="M0 35 H920 M0 70 H920 M0 105 H920" stroke="#191919" strokeWidth="1" />
                <path className="chart-area" d={area} fill={`url(#${gradientId})`} />
                <path
                  className="chart-line"
                  d={line}
                  fill="none"
                  stroke="var(--chart-accent)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pathLength="1"
                  vectorEffect="non-scaling-stroke"
                />
              </Chart>
            ) : (
              <Eyebrow>Historical chart feed is not connected yet.</Eyebrow>
            )}
          </ChartContent>
        </CollapseInner>
      </Collapse>
    </Section>
  )
}
