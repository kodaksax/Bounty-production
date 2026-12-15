// app/admin/users.tsx - People list (UX-14)
//
// Answers "who needs help?": filter by posters or helpers, how recently they
// were active (last_session_at; last_seen_at is null for everyone), ID state,
// account status and account class, and sort by last active. Served by the
// admin_people() RPC (20261211140100). External accounts are the default;
// internal and deleted accounts are opt-in and badged, never mixed in.
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { AdminStatusBadge } from '../../components/admin/AdminStatusBadge';
import { SupportInboxLink } from '../../components/admin/SupportInboxLink';
import {
  AdminBadge,
  AdminEmpty,
  AdminError,
  AdminErrorBanner,
  AdminFilterChips,
  AdminListFooter,
  AdminLoading,
  AdminScreen,
  AdminSearchBar,
  formatRelative,
} from '../../components/admin/AdminUI';
import { useAppTheme } from '../../hooks/use-app-theme';
import { useAdminList } from '../../hooks/useAdminList';
import {
  ID_STATE_LABEL,
  userOverviewClient,
  type PeopleClass,
  type PeopleFilters,
  type PeopleIdState,
  type PeopleRole,
  type PeopleSort,
  type PeopleStatus,
  type PersonRow,
} from '../../lib/admin/userOverviewClient';
import { ROUTES } from '../../lib/routes';

const ROLE_OPTIONS = ['all', 'posters', 'helpers'] as const;
const ACTIVE_OPTIONS = ['any', '7', '30', '90'] as const;
const ID_OPTIONS = ['all', 'verified', 'pending', 'needs_input', 'rejected', 'none'] as const;
const STATUS_OPTIONS = ['all', 'active', 'suspended', 'banned'] as const;
const CLASS_OPTIONS = ['external', 'internal', 'deleted', 'all'] as const;
const SORT_OPTIONS = ['last_active', 'created'] as const;

const ROLE_LABEL: Record<PeopleRole, string> = { all: 'Everyone', posters: 'Posters', helpers: 'Helpers' };
const ACTIVE_LABEL: Record<(typeof ACTIVE_OPTIONS)[number], string> = {
  any: 'Any time',
  '7': 'Active 7 days',
  '30': 'Active 30 days',
  '90': 'Active 90 days',
};
const ID_LABEL: Record<PeopleIdState, string> = {
  all: 'Any ID state',
  verified: 'ID verified',
  pending: 'ID in progress',
  needs_input: 'ID needs more',
  rejected: 'ID rejected',
  none: 'No ID check',
};
const STATUS_LABEL: Record<PeopleStatus, string> = { all: 'Any status', active: 'Active', suspended: 'Suspended', banned: 'Banned' };
const CLASS_LABEL: Record<PeopleClass, string> = {
  external: 'Real people',
  internal: 'Internal / test',
  deleted: 'Deleted accounts',
  all: 'All accounts',
};
const SORT_LABEL: Record<PeopleSort, string> = { last_active: 'Last active first', created: 'Newest first' };

const getId = (p: PersonRow) => p.id;

export default function AdminUsersScreen() {
  const router = useRouter();
  const { theme } = useAppTheme();

  const [search, setSearch] = useState('');
  const [role, setRole] = useState<PeopleRole>('all');
  const [active, setActive] = useState<(typeof ACTIVE_OPTIONS)[number]>('any');
  const [idState, setIdState] = useState<PeopleIdState>('all');
  const [status, setStatus] = useState<PeopleStatus>('all');
  const [personClass, setPersonClass] = useState<PeopleClass>('external');
  const [sort, setSort] = useState<PeopleSort>('last_active');
  const [moreOpen, setMoreOpen] = useState(false);

  const filters = useMemo<PeopleFilters>(
    () => ({
      search: search.trim() || undefined,
      role,
      activeDays: active === 'any' ? null : Number(active),
      idState,
      status,
      personClass,
      sort,
    }),
    [search, role, active, idState, status, personClass, sort]
  );

  const list = useAdminList<PersonRow, PeopleFilters>({
    filters,
    fetcher: userOverviewClient.fetchPeople,
    getId,
    debounceMs: 250,
  });
  const { items: people, total, isLoading, isLoadingMore, isRefreshing, error, hasMore, refetch, loadMore } = list;

  const filtered =
    !!filters.search || role !== 'all' || active !== 'any' || idState !== 'all' || status !== 'all' || personClass !== 'external';
  const clearFilters = useCallback(() => {
    setSearch('');
    setRole('all');
    setActive('any');
    setIdState('all');
    setStatus('all');
    setPersonClass('external');
  }, []);

  const openUser = useCallback((id: string) => router.push(ROUTES.ADMIN.USER_DETAIL(id) as never), [router]);
  const renderItem = useCallback(({ item }: { item: PersonRow }) => <PersonRowView item={item} onPress={openUser} />, [openUser]);
  const showFullError = !!error && people.length === 0 && !isLoading;
  const moreCount = [idState !== 'all', status !== 'all', personClass !== 'external', sort !== 'last_active'].filter(Boolean).length;

  return (
    <AdminScreen>
      <AdminHeader title="People" showBack backFallback={ROUTES.ADMIN.INDEX} />
      <SupportInboxLink onPress={() => router.push(ROUTES.ADMIN.SUPPORT.INBOX as never)} />

      <AdminSearchBar value={search} onChangeText={setSearch} placeholder="Search username, name, email or id…" />

      <View style={{ marginTop: theme.spacing.sm, gap: 6 }}>
        <AdminFilterChips options={ROLE_OPTIONS} value={role} onChange={setRole} labelFor={(o) => ROLE_LABEL[o]} />
        <AdminFilterChips options={ACTIVE_OPTIONS} value={active} onChange={setActive} labelFor={(o) => ACTIVE_LABEL[o]} />
        <TouchableOpacity
          onPress={() => setMoreOpen((v) => !v)}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: theme.spacing.lg, paddingVertical: 4 }}
          accessibilityRole="button"
          accessibilityState={{ expanded: moreOpen }}
          accessibilityLabel={`More filters${moreCount ? `, ${moreCount} set` : ''}`}
        >
          <MaterialIcons name={moreOpen ? 'expand-less' : 'tune'} size={16} color={theme.primary} />
          <Text style={{ fontSize: 13, color: theme.primary, fontWeight: '600' }}>
            {moreOpen ? 'Fewer filters' : `ID, status, accounts, sort${moreCount ? ` (${moreCount})` : ''}`}
          </Text>
        </TouchableOpacity>
        {moreOpen ? (
          <>
            <AdminFilterChips options={ID_OPTIONS} value={idState} onChange={setIdState} labelFor={(o) => ID_LABEL[o]} />
            <AdminFilterChips options={STATUS_OPTIONS} value={status} onChange={setStatus} labelFor={(o) => STATUS_LABEL[o]} />
            <AdminFilterChips options={CLASS_OPTIONS} value={personClass} onChange={setPersonClass} labelFor={(o) => CLASS_LABEL[o]} />
            <AdminFilterChips options={SORT_OPTIONS} value={sort} onChange={setSort} labelFor={(o) => SORT_LABEL[o]} />
          </>
        ) : null}
      </View>

      {error && people.length > 0 ? <AdminErrorBanner message={error} onRetry={refetch} /> : null}

      {showFullError ? (
        <AdminError
          title="Couldn't load people"
          message="The People list could not be read. It is served by admin_people, which needs an admin session."
          detail={error}
          onRetry={refetch}
        />
      ) : isLoading && people.length === 0 ? (
        <AdminLoading label="Loading people…" />
      ) : (
        <FlatList
          data={people}
          renderItem={renderItem}
          keyExtractor={getId}
          contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 40 }}
          refreshing={isRefreshing}
          onRefresh={refetch}
          onEndReached={loadMore}
          onEndReachedThreshold={0.4}
          ListEmptyComponent={
            <AdminEmpty
              icon="person-search"
              title="Nobody matches"
              description={filtered ? 'No account matches these filters.' : 'No accounts exist yet.'}
              actionLabel={filtered ? 'Clear filters' : 'Refresh'}
              onAction={filtered ? clearFilters : () => void refetch()}
            />
          }
          ListFooterComponent={
            <AdminListFooter shown={people.length} total={total} hasMore={hasMore} isLoadingMore={isLoadingMore} onLoadMore={loadMore} noun="people" />
          }
        />
      )}
    </AdminScreen>
  );
}

const PersonRowView = React.memo(function PersonRowView({ item, onPress }: { item: PersonRow; onPress: (id: string) => void }) {
  const { theme } = useAppTheme();
  const side =
    item.posted > 0 && (item.offers > 0 || item.hires > 0)
      ? 'Poster and helper'
      : item.posted > 0
        ? 'Poster'
        : item.offers > 0 || item.hires > 0
          ? 'Helper'
          : 'No jobs or offers yet';

  return (
    <TouchableOpacity
      style={{
        backgroundColor: theme.surface,
        borderRadius: theme.radius.lg,
        padding: theme.spacing.lg,
        marginBottom: theme.spacing.md,
        borderWidth: 1,
        borderColor: theme.border,
      }}
      onPress={() => onPress(item.id)}
      accessibilityRole="button"
      accessibilityLabel={`${item.username}, ${item.accountStatus}${item.isInternal ? ', internal account' : ''}, ${side}`}
    >
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 16, fontWeight: '600', color: theme.text }} numberOfLines={1}>
            @{item.username}
          </Text>
          {item.email ? (
            <Text style={{ fontSize: 13, color: theme.textSecondary, marginTop: 2 }} numberOfLines={1}>
              {item.email}
            </Text>
          ) : null}
        </View>
        {item.personClass === 'internal' ? <AdminBadge label="Internal" tone="info" icon="science" /> : null}
        {item.personClass === 'deleted' ? <AdminBadge label="Deleted" tone="error" icon="delete" /> : null}
        <AdminStatusBadge status={item.accountStatus as 'active' | 'suspended' | 'banned'} type="user" />
      </View>

      <View style={[styles.stats, { borderColor: theme.border, marginTop: theme.spacing.md }]}>
        <Stat label="Jobs posted" value={item.posted} />
        <Stat label="Offers made" value={item.offers} />
        <Stat label="Hired" value={item.hires} />
      </View>

      <View style={[styles.footer, { marginTop: theme.spacing.md }]}>
        <Text style={{ fontSize: 12, color: theme.textSecondary }}>{side}</Text>
        <View style={styles.metaItem}>
          <MaterialIcons
            name={item.idState === 'verified' ? 'verified' : 'badge'}
            size={14}
            color={item.idState === 'verified' ? theme.success : theme.textSecondary}
          />
          <Text style={{ fontSize: 12, color: theme.textSecondary }}>{ID_STATE_LABEL[item.idState]}</Text>
        </View>
        {item.balanceFrozen ? (
          <View style={styles.metaItem}>
            <MaterialIcons name="ac-unit" size={14} color={theme.info} />
            <Text style={{ fontSize: 12, color: theme.info, fontWeight: '600' }}>Frozen</Text>
          </View>
        ) : null}
        <Text style={{ fontSize: 12, color: theme.textDisabled, marginLeft: 'auto' }}>
          {item.lastSessionAt ? `Active ${formatRelative(item.lastSessionAt)}` : 'Never active'}
        </Text>
      </View>
    </TouchableOpacity>
  );
});

function Stat({ label, value }: { label: string; value: number }) {
  const { theme } = useAppTheme();
  return (
    <View style={{ flex: 1, alignItems: 'center' }}>
      <Text style={{ fontSize: 16, fontWeight: '700', color: theme.text }}>{value.toLocaleString()}</Text>
      <Text style={{ fontSize: 11, color: theme.textSecondary, marginTop: 2 }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  stats: { flexDirection: 'row', paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  footer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  metaItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
});
