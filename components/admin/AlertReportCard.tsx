// components/admin/AlertReportCard.tsx — Allure-style summary of the attention
// band: a titled card with a total, a donut split by severity and a legend.
import { StyleSheet, Text, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { useAppTheme } from '../../hooks/use-app-theme';
import type { AttentionBand } from '../../lib/admin/adminOverviewClient';

const SIZE = 168;
const STROKE = 28;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** Titled card with a divided header, shared by the report and the number tiles. */
export function ReportCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  const { theme } = useAppTheme();
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: theme.surface, borderColor: theme.border, borderRadius: theme.radius.lg },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
        <Text style={{ fontSize: 12, color: theme.textSecondary }}>{subtitle}</Text>
      </View>
      {children}
    </View>
  );
}

export function AlertReportCard({ band, range }: { band: AttentionBand; range: string }) {
  const { theme } = useAppTheme();
  const sum = (tone: 'error' | 'warning') =>
    band.items.reduce((total, i) => (i.tone === tone ? total + i.count : total), 0);
  const segments = [
    { label: 'Critical', value: sum('error'), color: theme.error },
    { label: 'Warnings', value: sum('warning'), color: theme.warning },
  ];
  const total = segments.reduce((n, s) => n + s.value, 0);
  // A green ring means all clear, so it needs every source to have been read.
  const emptyColor = band.failed.length ? theme.border : theme.success;

  let offset = 0;
  return (
    <ReportCard title="Alert report" subtitle={range}>
      <View style={styles.body}>
        <View style={styles.donut}>
          <Svg width={SIZE} height={SIZE}>
            <Circle
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              stroke={total ? theme.border : emptyColor}
              strokeWidth={STROKE}
              fill="none"
            />
            {total > 0 &&
              segments.map((s) => {
                const length = (s.value / total) * CIRCUMFERENCE;
                const start = offset;
                offset += length;
                return s.value ? (
                  <Circle
                    key={s.label}
                    cx={SIZE / 2}
                    cy={SIZE / 2}
                    r={RADIUS}
                    stroke={s.color}
                    strokeWidth={STROKE}
                    strokeDasharray={`${length} ${CIRCUMFERENCE - length}`}
                    strokeDashoffset={-start}
                    transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
                    fill="none"
                  />
                ) : null;
              })}
          </Svg>
          <View style={styles.center} pointerEvents="none">
            <Text style={[styles.total, { color: theme.text }]}>{total.toLocaleString()}</Text>
            <Text style={{ fontSize: 12, color: theme.textSecondary }}>open items</Text>
          </View>
        </View>
        <View style={styles.legend}>
          {segments.map((s) => (
            <View key={s.label} style={styles.legendRow}>
              <View style={[styles.dot, { backgroundColor: s.color }]} />
              <Text style={{ fontSize: 13, color: theme.textSecondary }}>
                {s.label} {total ? `${Math.round((s.value / total) * 100)}%` : ''}
              </Text>
            </View>
          ))}
        </View>
      </View>
    </ReportCard>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, marginBottom: 24, overflow: 'hidden' },
  header: { padding: 16, gap: 2, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 18, fontWeight: '700' },
  body: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-around', padding: 16, gap: 16 },
  donut: { width: SIZE, height: SIZE },
  center: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  total: { fontSize: 32, fontWeight: '800' },
  legend: { gap: 8 },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 10, height: 10, borderRadius: 5 },
});
