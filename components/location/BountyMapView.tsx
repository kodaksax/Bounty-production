import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Animated,
    Text,
    TouchableOpacity,
    View,
    type DimensionValue,
} from 'react-native';
import ClusteredMapView from 'react-native-map-clustering';
import { Marker, type Region } from 'react-native-maps';
import { isNativeMapAvailable, mapProvider } from '../../lib/config/maps';
import { useLocation } from '../../app/hooks/useLocation';
import { inFilter, useRealtimeRefresh } from '../../hooks/useRealtimeRefresh';
import { consumeIsFirstBountyListViewOfSession } from '../../lib/analytics/sessionFlags';
import { analyticsService } from '../../lib/services/analytics-service';
import { authProfileService } from '../../lib/services/auth-profile-service';
import {
    searchBountiesNearby,
    type NearbyBounty,
} from '../../lib/services/bounty-location-service';
import { reportError } from '../../lib/services/monitoring';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { normalizeReadError } from '../../lib/utils/read-error';
import { coarseRegionFromLocationText, getDeviceServiceabilityContext } from '../../lib/utils/serviceable-region';

// Continental US centroid — starting viewport only, when we have neither the
// bounty poster's approx point nor the viewer's device location yet.
const FALLBACK_REGION: Region = {
  latitude: 39.8283,
  longitude: -98.5795,
  latitudeDelta: 25,
  longitudeDelta: 25,
};

interface AnimatedPinProps {
  selected: boolean;
}

function AnimatedPin({ selected }: AnimatedPinProps) {
  const { theme } = useAppThemeContext();
  const scale = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.spring(scale, { toValue: 1, useNativeDriver: true, friction: 6, tension: 80 }).start();
  }, [scale]);

  return (
    <Animated.View
      style={{
        transform: [
          {
            scale: selected
              ? scale.interpolate({ inputRange: [0, 1], outputRange: [0, 1.25] })
              : scale,
          },
        ],
        width: 22,
        height: 22,
        borderRadius: 11,
        backgroundColor: theme.primary,
        borderWidth: 3,
        borderColor: '#fff',
        shadowColor: '#000',
        shadowOpacity: 0.25,
        shadowRadius: 3,
        shadowOffset: { width: 0, height: 1 },
      }}
    />
  );
}

interface BountyMapViewProps {
  category?: string | null;
  height?: DimensionValue;
}

/**
 * Mounting any map view on an Android binary without a Google Maps key is a
 * native crash, so callers get a placeholder instead — whatever they gate on.
 */
export function BountyMapView(props: BountyMapViewProps) {
  if (!isNativeMapAvailable) return <MapUnavailable height={props.height} />;
  return <BountyMapViewInner {...props} />;
}

function MapUnavailable({ height = '100%' }: { height?: DimensionValue }) {
  const { theme } = useAppThemeContext();
  return (
    <View style={{ height, width: '100%', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <MaterialIcons name="map" size={28} color={theme.textSecondary} />
      <Text style={{ color: theme.textSecondary, marginTop: 8, textAlign: 'center' }}>
        Map view isn't available on this device yet.
      </Text>
    </View>
  );
}

function BountyMapViewInner({ category, height = '100%' }: BountyMapViewProps) {
  const { theme } = useAppThemeContext();
  const router = useRouter();
  const { location: userLocation, permission } = useLocation();
  const [bounties, setBounties] = useState<NearbyBounty[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  // A failed load keeps the pins already shown and says so over the map;
  // an empty map after a dropped connection read as "nothing near you".
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  /** `quiet`: a pin changed while the map is open. No spinner, no analytics. */
  const load = useCallback(async (quiet = false) => {
    const seq = ++loadSeqRef.current;
    if (!quiet) setIsLoading(true);
    try {
      const results = await searchBountiesNearby({
        latitude: userLocation?.latitude,
        longitude: userLocation?.longitude,
        radiusMiles: null, // Anywhere — the map itself is the filter (pan/zoom)
        category: category ?? null,
        limit: 100,
        throwOnError: true,
      });
      if (seq !== loadSeqRef.current) return;
      setLoadFailed(false);
      const plottable = results.filter(
        b => b.approx_latitude != null && b.approx_longitude != null
      );
      setBounties(plottable);
      if (quiet) return;
      analyticsService.trackEvent('bounty_list_viewed', {
        results_count: plottable.length,
        source: 'map',
        filters_applied: category ? [`category:${category}`] : [],
        has_location_permission: Boolean(permission?.granted),
        role: authProfileService.getPrimaryRoleForAnalytics() ?? 'none',
        is_first_view_of_session: consumeIsFirstBountyListViewOfSession(),
        // metro_region (not `region`) — getDeviceServiceabilityContext()
        // below already emits a differently-scoped `region` (device locale).
        metro_region: coarseRegionFromLocationText(authProfileService.getCurrentProfile()?.location),
        ...getDeviceServiceabilityContext(),
      });
    } catch (error) {
      if (quiet || seq !== loadSeqRef.current) return;
      reportError(normalizeReadError(error, { operation: 'map.load', workflow: 'bounty' }), {
        screen: 'bounty_map',
        recovery: 'retry_offered',
      });
      setLoadFailed(true);
    } finally {
      if (seq === loadSeqRef.current) setIsLoading(false);
    }
  }, [userLocation?.latitude, userLocation?.longitude, category, permission?.granted]);

  useEffect(() => {
    load();
  }, [load]);

  // A job on the map may be edited, moved or taken while it is open.
  const pinIdsFilter = inFilter('id', bounties.map(b => b.id).sort());
  useRealtimeRefresh({
    topic: 'bounty-map',
    enabled: !!pinIdsFilter,
    watch: pinIdsFilter ? [{ table: 'bounties', filter: pinIdsFilter }] : [],
    onChange: () => void load(true),
  });

  const initialRegion: Region = useMemo(() => {
    if (userLocation) {
      return {
        latitude: userLocation.latitude,
        longitude: userLocation.longitude,
        latitudeDelta: 0.3,
        longitudeDelta: 0.3,
      };
    }
    return FALLBACK_REGION;
  }, [userLocation]);

  const selected = bounties.find(b => b.id === selectedId) || null;

  return (
    <View style={{ height, width: '100%' }}>
      <ClusteredMapView
        // @ts-ignore — react-native-map-clustering's types lag react-native-maps'
        provider={mapProvider}
        style={{ flex: 1 }}
        initialRegion={initialRegion}
        showsTraffic
        showsUserLocation
        showsMyLocationButton
        onPress={() => setSelectedId(null)}
        radius={50}
        extent={512}
        nodeSize={64}
      >
        {bounties.map(bounty => (
          <Marker
            key={bounty.id}
            coordinate={{ latitude: bounty.approx_latitude!, longitude: bounty.approx_longitude! }}
            onPress={() => setSelectedId(bounty.id)}
            tracksViewChanges={false}
          >
            <AnimatedPin selected={selectedId === bounty.id} />
          </Marker>
        ))}
      </ClusteredMapView>

      {isLoading && (
        <View
          style={{
            position: 'absolute',
            top: 12,
            alignSelf: 'center',
            backgroundColor: theme.surface,
            borderRadius: 999,
            padding: 8,
          }}
        >
          <ActivityIndicator size="small" color={theme.primary} />
        </View>
      )}

      {!isLoading && loadFailed && (
        <TouchableOpacity
          onPress={() => void load()}
          style={{
            position: 'absolute',
            top: 12,
            alignSelf: 'center',
            flexDirection: 'row',
            alignItems: 'center',
            backgroundColor: theme.surface,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: theme.border,
            paddingHorizontal: 14,
            paddingVertical: 8,
          }}
          accessibilityRole="button"
          accessibilityLabel="Couldn't load bounties. Try again"
          testID="map-load-error"
        >
          <MaterialIcons name="cloud-off" size={16} color={theme.textSecondary} />
          <Text style={{ color: theme.text, fontWeight: '600', marginLeft: 6 }}>
            Couldn&apos;t load bounties · Try again
          </Text>
        </TouchableOpacity>
      )}

      {selected && (
        <TouchableOpacity
          onPress={() => router.push(`/bounty/${selected.id}?source=map` as any)}
          style={{
            position: 'absolute',
            left: 12,
            right: 12,
            bottom: 12,
            backgroundColor: theme.surface,
            borderRadius: 12,
            padding: 14,
            borderWidth: 1,
            borderColor: theme.border,
            shadowColor: '#000',
            shadowOpacity: 0.15,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 2 },
          }}
          accessibilityRole="button"
          accessibilityLabel={`Open bounty ${selected.title}`}
        >
          <View
            style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
          >
            <Text
              style={{
                color: theme.text,
                fontWeight: '700',
                fontSize: 15,
                flex: 1,
                marginRight: 8,
              }}
              numberOfLines={1}
            >
              {selected.title}
            </Text>
            <Text style={{ color: theme.primaryLight, fontWeight: '800', fontSize: 15 }}>
              {selected.is_for_honor ? 'Honor' : `$${Number(selected.amount).toFixed(0)}`}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 4 }}>
            <MaterialIcons name="place" size={13} color={theme.textSecondary} />
            <Text style={{ color: theme.textSecondary, fontSize: 12, marginLeft: 3 }}>
              {selected.neighborhood || 'Nearby'}
              {selected.distance_miles != null ? ` · ${selected.distance_miles.toFixed(1)} mi` : ''}
            </Text>
          </View>
        </TouchableOpacity>
      )}
    </View>
  );
}

export default BountyMapView;
