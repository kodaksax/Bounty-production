import { MaterialIcons } from '@expo/vector-icons';
import type { BountyDraft } from 'app/hooks/useBountyDraft';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Keyboard, Linking, Platform, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  addressAutocompleteService,
  isPlaceDetailsError,
  type AddressSuggestion,
} from '../../../../lib/services/address-autocomplete-service';
import { locationService } from '../../../../lib/services/location-service';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../../lib/themes/types';
import type { ComposerTelemetry } from '../composerTelemetry';
import { QuickStepLayout } from './QuickStepLayout';
import { findTaskTemplateByTitle } from './taskTemplates';
import { withAlpha } from '../../../../lib/utils';

interface StepWhereProps {
  draft: BountyDraft;
  onUpdate: (data: Partial<BountyDraft>) => void;
  onNext: () => void;
  onBack: () => void;
  /** Back to step 1 on the details. With it, a job that came from a template
   * is summed up above the address, so the poster sees what the template
   * filled in and can change it. Omitted when editing a live bounty. */
  onEditTask?: () => void;
  /** True while the parent persists this step onto a live bounty. */
  isSaving?: boolean;
  /** Drop-off events. Omitted when this screen edits a live bounty. */
  telemetry?: ComposerTelemetry;
  step: number;
  totalSteps: number;
}

/**
 * Step 3 — where the work happens.
 *
 * In-person bounties must carry coordinates or they never match nearby hunters
 * (hunter_service_areas proximity notifications + the feed's radius search), so
 * a typed address must resolve to coordinates before advancing. Typing shows
 * Places suggestions; picking one pins the exact coordinates. If the poster
 * skips the list, Continue re-surfaces the suggestions rather than guessing,
 * and only falls back to the device geocoder when Places has nothing (outage,
 * no key) so posting is never hard-blocked.
 */
export function StepWhere({ draft, onUpdate, onNext, onBack, onEditTask, isSaving = false, telemetry, step, totalSteps }: StepWhereProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const template = findTaskTemplateByTitle(draft.title);

  const [isLocating, setIsLocating] = useState(false);
  const [isResolving, setIsResolving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True once the poster taps "Use current location" — drives the selected
  // styling and the "Current location" label on the review step.
  const [usedCurrentLocation, setUsedCurrentLocation] = useState(
    draft.latitude != null && draft.longitude != null && !draft.location
  );

  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isSelecting, setIsSelecting] = useState(false);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every search/selection so a slow response for an older query
  // can't reopen the list after the poster has moved on.
  const searchSeq = useRef(0);
  const addressActionSeq = useRef(0);
  const currentAddress = useRef(draft.location);
  const placesEnabled = addressAutocompleteService.isConfigured();

  useEffect(() => () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    searchSeq.current += 1;
    addressActionSeq.current += 1;
  }, []);

  const isOnline = draft.workType === 'online';
  const addressResolved = !isOnline && !usedCurrentLocation && draft.latitude != null && draft.longitude != null;

  const showAddressError = (message: string) => {
    setError(message);
    telemetry?.validationShown({ step, title: draft.title, field: 'location', rule: 'address_unresolved' });
  };

  const cancelPendingSearch = () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = null;
    searchSeq.current += 1;
    setIsSearching(false);
  };

  const invalidatePendingAddressActions = () => {
    addressActionSeq.current += 1;
    setIsLocating(false);
    setIsSelecting(false);
    setIsResolving(false);
    return addressActionSeq.current;
  };

  const fetchSuggestions = async (query: string): Promise<AddressSuggestion[] | null> => {
    const seq = ++searchSeq.current;
    setIsSearching(true);
    try {
      const results = await addressAutocompleteService.searchAddresses(query);
      if (seq !== searchSeq.current) return null; // superseded
      setSuggestions(results);
      return results;
    } finally {
      if (seq === searchSeq.current) setIsSearching(false);
    }
  };

  const handleUseCurrentLocation = async () => {
    const actionSeq = invalidatePendingAddressActions();
    cancelPendingSearch();
    setSuggestions([]);
    setError(null);
    setIsLocating(true);
    try {
      // Check current permission status first.
      const permStatus = await locationService.getPermissionStatus();
      if (actionSeq !== addressActionSeq.current) return;

      if (!permStatus.granted) {
        if (!permStatus.canAskAgain) {
          // Permission permanently denied — tell the user where to fix it.
          Alert.alert(
            'Location access required',
            'Location permission is disabled. Please enable it in your device settings so we can use your current location.',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Open Settings',
                onPress: () => {
                  if (Platform.OS === 'ios') {
                    Linking.openURL('app-settings:');
                  } else {
                    Linking.openSettings();
                  }
                },
              },
            ]
          );
          // isLocating is cleared by the finally block below.
          return;
        }

        // Permission not yet requested (or denied but can ask again) — request now.
        const requested = await locationService.requestPermission();
        if (actionSeq !== addressActionSeq.current) return;
        if (!requested.granted) {
          if (!requested.canAskAgain) {
            Alert.alert(
              'Location Permission Required',
              'Please enable location access in your device settings to use this feature.',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Open Settings',
                  onPress: () => {
                    if (Platform.OS === 'ios') {
                      Linking.openURL('app-settings:');
                    } else {
                      Linking.openSettings();
                    }
                  },
                },
              ]
            );
          } else {
            setError('Location permission denied. You can search a ZIP code or address instead.');
          }
          return;
        }
      }

      const coords = await locationService.getCurrentLocation();
      if (actionSeq !== addressActionSeq.current) return;
      if (!coords) {
        setError('We could not get your location right now. Please try again or search an address.');
        return;
      }
      const detail = await locationService.reverseGeocodeDetailed(coords);
      if (actionSeq !== addressActionSeq.current) return;
      const location = detail?.formattedAddress || 'Current location';
      currentAddress.current = location;
      onUpdate({
        workType: 'in_person',
        latitude: coords.latitude,
        longitude: coords.longitude,
        location,
        neighborhood: detail?.neighborhood,
        zipCode: detail?.postalCode,
      });
      setUsedCurrentLocation(true);
    } catch {
      if (actionSeq === addressActionSeq.current) {
        setError('We could not get your location right now. Please try again or search an address.');
      }
    } finally {
      if (actionSeq === addressActionSeq.current) setIsLocating(false);
    }
  };

  const handleAddressChange = (value: string) => {
    invalidatePendingAddressActions();
    cancelPendingSearch();
    currentAddress.current = value;
    setError(null);
    setUsedCurrentLocation(false);
    setSuggestions([]);
    // Coordinates and ZIP belong to the previous address — drop them so the
    // geocode below runs against what the poster actually typed.
    onUpdate({ workType: 'in_person', location: value, latitude: undefined, longitude: undefined, neighborhood: undefined, zipCode: undefined });

    if (!placesEnabled) return;
    if (value.trim().length < 2) {
      return;
    }
    debounceTimer.current = setTimeout(() => {
      fetchSuggestions(value);
    }, 350);
  };

  const handleSelectSuggestion = async (suggestion: AddressSuggestion) => {
    const actionSeq = invalidatePendingAddressActions();
    cancelPendingSearch();
    setSuggestions([]);
    setError(null);
    setUsedCurrentLocation(false);
    Keyboard.dismiss();
    currentAddress.current = suggestion.description;
    onUpdate({ workType: 'in_person', location: suggestion.description, latitude: undefined, longitude: undefined, neighborhood: undefined, zipCode: undefined });

    setIsSelecting(true);
    try {
      const details = await addressAutocompleteService.getPlaceDetails(suggestion.placeId);
      if (actionSeq !== addressActionSeq.current) return;
      if (!isPlaceDetailsError(details) && details.latitude != null && details.longitude != null) {
        onUpdate({
          workType: 'in_person',
          location: details.formattedAddress || suggestion.description,
          latitude: details.latitude,
          longitude: details.longitude,
          neighborhood: details.components?.neighborhood || details.components?.city || undefined,
          zipCode: details.components?.postalCode || undefined,
        });
        return;
      }
      // Place details failed — the suggestion text is still a real address,
      // so let the device geocoder pin it.
      const coords = await locationService.geocodeAddress(suggestion.description);
      if (actionSeq !== addressActionSeq.current) return;
      if (!coords) {
        showAddressError("We couldn't pin that address. Try another suggestion or use your current location.");
        return;
      }
      const detail = await locationService.reverseGeocodeDetailed(coords).catch(() => null);
      if (actionSeq !== addressActionSeq.current) return;
      onUpdate({ latitude: coords.latitude, longitude: coords.longitude, neighborhood: detail?.neighborhood, zipCode: detail?.postalCode });
    } catch {
      if (actionSeq === addressActionSeq.current) {
        showAddressError('Could not verify that address right now. Check your connection and try again.');
      }
    } finally {
      if (actionSeq === addressActionSeq.current) setIsSelecting(false);
    }
  };

  const handleSelectOnline = () => {
    invalidatePendingAddressActions();
    cancelPendingSearch();
    setError(null);
    setUsedCurrentLocation(false);
    setSuggestions([]);
    currentAddress.current = '';
    // Online bounties carry no address or coordinates — bountyService drops
    // them from the payload anyway when work_type is 'online'.
    onUpdate({
      workType: 'online',
      location: '',
      latitude: undefined,
      longitude: undefined,
      neighborhood: undefined,
      zipCode: undefined,
    });
  };

  const handleContinue = async () => {
    if (isOnline || (draft.latitude != null && draft.longitude != null)) {
      telemetry?.nextTapped({ step, draft, blocked: false, missingField: null });
      onNext();
      return;
    }

    const actionSeq = invalidatePendingAddressActions();
    const address = draft.location || '';
    currentAddress.current = address;
    setIsResolving(true);
    setError(null);
    // Stays like this if the poster edits the address before this resolves:
    // the tap didn't advance, and nothing is wrong with the field yet.
    let tapOutcome: { blocked: boolean; missingField: 'location' | null } = { blocked: true, missingField: null };
    const unresolved = { blocked: true, missingField: 'location' as const };
    try {
      // The poster typed but never picked a suggestion. If Places recognises
      // the text, make them choose the exact match instead of silently pinning
      // whatever the device geocoder guesses.
      if (placesEnabled) {
        cancelPendingSearch();
        const matches = await fetchSuggestions(address);
        if (actionSeq !== addressActionSeq.current || matches === null) return;
        if (matches && matches.length > 0) {
          tapOutcome = unresolved;
          showAddressError('Select your address from the suggestions so hunters nearby can find it.');
          return;
        }
      }
      const coords = await locationService.geocodeAddress(address);
      if (actionSeq !== addressActionSeq.current || currentAddress.current !== address) return;
      if (!coords) {
        tapOutcome = unresolved;
        showAddressError("We couldn't locate that address. Try a more specific address, or use your current location.");
        return;
      }
      // geocodeAddress only returns coordinates; reverse-geocode to also capture
      // the coarse locality used by the "New Bounty Near You in <city>"
      // notification, and the ZIP for the exact-ZIP match. Non-fatal —
      // coordinates are what matter.
      let neighborhood: string | undefined;
      let zipCode: string | undefined;
      try {
        const detail = await locationService.reverseGeocodeDetailed(coords);
        neighborhood = detail?.neighborhood || undefined;
        zipCode = detail?.postalCode || undefined;
      } catch {
        // ignore — locality is a nice-to-have
      }
      if (actionSeq !== addressActionSeq.current || currentAddress.current !== address) return;
      onUpdate({ latitude: coords.latitude, longitude: coords.longitude, neighborhood, zipCode });
      tapOutcome = { blocked: false, missingField: null };
      onNext();
    } catch {
      if (actionSeq === addressActionSeq.current) {
        tapOutcome = unresolved;
        showAddressError('Could not verify that address right now. Check your connection and try again.');
      }
    } finally {
      telemetry?.nextTapped({ step, draft, ...tapOutcome });
      if (actionSeq === addressActionSeq.current) setIsResolving(false);
    }
  };

  const locationMissing = !isOnline && (draft.location || '').trim().length < 3;
  const canContinue = !isSelecting && !locationMissing;
  const showSuggestions = !isOnline && !usedCurrentLocation && !addressResolved && suggestions.length > 0;

  // No message explains a disabled Continue here, so the block first reaches
  // the poster when they tap it. An in-flight lookup isn't a missing field.
  const handleContinueBlocked = () => {
    telemetry?.nextTapped({ step, draft, blocked: true, missingField: locationMissing ? 'location' : null });
    if (locationMissing) {
      telemetry?.validationShown({ step, title: draft.title, field: 'location', rule: 'location_required' });
    }
  };

  return (
    <QuickStepLayout
      step={step}
      totalSteps={totalSteps}
      onBack={onBack}
      title={'Where does this\nneed to happen?'}
      ctaLabel={isResolving ? 'Locating…' : isSaving ? 'Saving…' : 'Continue'}
      ctaDisabled={!canContinue}
      ctaBusy={isResolving || isSaving}
      onCta={handleContinue}
      onCtaBlocked={telemetry ? handleContinueBlocked : undefined}
    >
      {/* What the template filled in on step 1, which this step otherwise
          never shows: a template tap comes straight here. */}
      {onEditTask && template ? (
        <View style={styles.taskSummary} testID="step-where-task-summary">
          <MaterialIcons name={template.icon} size={18} color={theme.primary} style={styles.taskSummaryIcon} />
          <View style={styles.taskSummaryText}>
            <Text style={styles.taskSummaryTitle} numberOfLines={1}>
              {template.title}
            </Text>
            {draft.description?.trim() ? (
              <Text style={styles.taskSummaryDetail} numberOfLines={2}>
                {draft.description.trim()}
              </Text>
            ) : null}
          </View>
          <TouchableOpacity
            onPress={onEditTask}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            accessibilityRole="button"
            accessibilityLabel="Edit what you need done"
            testID="step-where-edit-task"
          >
            <Text style={styles.taskSummaryEdit}>Edit</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Use current location */}
      <TouchableOpacity
        onPress={handleUseCurrentLocation}
        disabled={isLocating}
        activeOpacity={0.8}
        style={[
          styles.row,
          usedCurrentLocation ? { backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.22) : withAlpha(theme.primary, 0.12) } : null,
        ]}
        accessibilityRole="button"
        accessibilityLabel="Use current location"
        accessibilityState={{ selected: usedCurrentLocation }}
      >
        {isLocating ? (
          <ActivityIndicator size="small" color={theme.text} />
        ) : (
          <MaterialIcons
            name="my-location"
            size={22}
            color={usedCurrentLocation ? theme.primary : theme.text}
          />
        )}
        <Text
          style={[
            styles.rowLabel,
            { color: usedCurrentLocation ? theme.primary : theme.text },
          ]}
        >
          Use current location
        </Text>
      </TouchableOpacity>

      {/* Search address */}
      <View style={styles.row}>
        <MaterialIcons name="search" size={22} color={theme.textSecondary} />
        <TextInput
          value={usedCurrentLocation ? '' : draft.location}
          onChangeText={handleAddressChange}
          placeholder="ZIP / postal code or address"
          placeholderTextColor={theme.textSecondary}
          style={styles.input}
          autoCorrect={false}
          keyboardType="default"
          returnKeyType="search"
          accessibilityLabel="ZIP / postal code or address"
        />
        {isSearching || isSelecting ? (
          <ActivityIndicator size="small" color={theme.textSecondary} />
        ) : addressResolved ? (
          <MaterialIcons name="check-circle" size={22} color={theme.primary} accessibilityLabel="Address verified" />
        ) : null}
      </View>

      {showSuggestions ? (
        <View style={styles.suggestions} accessibilityLiveRegion="polite">
          {suggestions.map((s, i) => (
            <TouchableOpacity
              key={s.id}
              onPress={() => handleSelectSuggestion(s)}
              activeOpacity={0.7}
              style={[styles.suggestionRow, i > 0 ? styles.suggestionDivider : null]}
              accessibilityRole="button"
              accessibilityLabel={`Select address: ${s.description}`}
            >
              <MaterialIcons name="place" size={20} color={theme.textSecondary} />
              <View style={styles.suggestionText}>
                <Text style={styles.suggestionMain} numberOfLines={1}>{s.mainText}</Text>
                {s.secondaryText ? (
                  <Text style={styles.suggestionSecondary} numberOfLines={1}>{s.secondaryText}</Text>
                ) : null}
              </View>
            </TouchableOpacity>
          ))}
          <Text style={styles.attribution}>Powered by Google</Text>
        </View>
      ) : null}

      {usedCurrentLocation && draft.location ? (
        <Text style={styles.resolved} numberOfLines={2}>
          {draft.location}
        </Text>
      ) : null}

      {/* Online — no address needed */}
      <TouchableOpacity
        onPress={handleSelectOnline}
        activeOpacity={0.8}
        style={[
          styles.row,
          isOnline ? { backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.22) : withAlpha(theme.primary, 0.12) } : null,
        ]}
        accessibilityRole="button"
        accessibilityLabel="This can be done online"
        accessibilityState={{ selected: isOnline }}
      >
        <MaterialIcons name="language" size={22} color={isOnline ? theme.primary : theme.text} />
        <Text style={[styles.rowLabel, { color: isOnline ? theme.primary : theme.text }]}>
          This can be done online
        </Text>
      </TouchableOpacity>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Text style={styles.privacy}>
        {isOnline
          ? 'Online bounties can be completed from anywhere — no address is shared.'
          : "Only your neighborhood is shown publicly. Your exact address isn't shared until you accept someone for the job."}
      </Text>
    </QuickStepLayout>
  );
}

export default StepWhere;

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 64,
      borderRadius: 24,
      paddingHorizontal: 22,
      backgroundColor: theme.surfaceSecondary,
      marginBottom: 14,
    },
    rowLabel: { marginLeft: 14, fontSize: 18, fontWeight: '700' },
    input: {
      flex: 1,
      marginLeft: 14,
      fontSize: 18,
      color: theme.text,
      paddingVertical: 0,
    },
    suggestions: {
      marginTop: -6,
      marginBottom: 14,
      borderRadius: 20,
      backgroundColor: theme.surfaceSecondary,
      overflow: 'hidden',
    },
    suggestionRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 18, paddingVertical: 12 },
    suggestionDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
    suggestionText: { flex: 1, marginLeft: 12 },
    suggestionMain: { fontSize: 16, fontWeight: '600', color: theme.text },
    suggestionSecondary: { marginTop: 2, fontSize: 13, color: theme.textSecondary },
    attribution: { paddingHorizontal: 18, paddingBottom: 8, fontSize: 12, color: theme.textSecondary, textAlign: 'right' },
    resolved: { marginTop: 2, marginBottom: 8, fontSize: 14, color: theme.textSecondary },
    error: { marginTop: 4, fontSize: 14, color: theme.error },
    privacy: { marginTop: 20, fontSize: 13, lineHeight: 19, color: theme.textSecondary },
    taskSummary: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingHorizontal: 18,
      paddingVertical: 14,
      marginBottom: 18,
      borderRadius: 20,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.border,
    },
    taskSummaryIcon: { marginTop: 2 },
    taskSummaryText: { flex: 1, marginLeft: 12, marginRight: 12 },
    taskSummaryTitle: { fontSize: 16, fontWeight: '700', color: theme.text },
    taskSummaryDetail: { marginTop: 2, fontSize: 14, lineHeight: 20, color: theme.textSecondary },
    taskSummaryEdit: { fontSize: 15, fontWeight: '700', color: theme.primary },
  });
}
