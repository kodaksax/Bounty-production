import { MaterialIcons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    FlatList,
    Text,
    TextInput,
    TouchableOpacity,
    View,
    type TextInputProps,
} from 'react-native';
import { addressAutocompleteService, type AddressSuggestion } from '../lib/services/address-autocomplete-service';
import { sanitizeAddressText } from '../lib/utils/address-sanitization';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import { withAlpha } from '../lib/utils';

interface AddressAutocompleteProps extends Omit<TextInputProps, 'onChangeText'> {
  value: string;
  onChangeText: (text: string) => void;
  onSelectAddress?: (suggestion: AddressSuggestion) => void;
  onFetchDetails?: (placeId: string) => Promise<void>;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
  suggestionsClassName?: string;
  disabled?: boolean;
  minChars?: number;
  debounceMs?: number;
  showSavedAddresses?: boolean;
  savedAddresses?: Array<{ id: string; label: string; address: string }>;
  userLocation?: { latitude: number; longitude: number };
  searchRadius?: number;
  countryCode?: string; // e.g., 'us' for United States
}

/**
 * AddressAutocomplete Component
 * 
 * A reusable address autocomplete component that integrates with Google Places API.
 * Provides real-time address suggestions as the user types.
 * 
 * @example
 * ```tsx
 * <AddressAutocomplete
 *   value={address}
 *   onChangeText={setAddress}
 *   onSelectAddress={(suggestion) => {
 *     setAddress(suggestion.description);
 *   }}
 *   placeholder="Enter address"
 *   minChars={3}
 *   debounceMs={500}
 * />
 * ```
 */
export function AddressAutocomplete({
  value,
  onChangeText,
  onSelectAddress,
  onFetchDetails,
  placeholder = 'Enter address',
  className,
  inputClassName,
  suggestionsClassName,
  disabled = false,
  minChars = 2,
  debounceMs = 500,
  showSavedAddresses = false,
  savedAddresses = [],
  userLocation,
  searchRadius = 50000, // 50km default
  countryCode,
  ...inputProps
}: AddressAutocompleteProps) {
  const { theme } = useAppThemeContext();
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestionCount, setSuggestionCount] = useState(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isConfigured = addressAutocompleteService.isConfigured();

  // Fetch address suggestions with debouncing
  const fetchSuggestions = useCallback(
    async (query: string) => {
      if (!isConfigured) {
        return;
      }

      if (!query || query.trim().length < minChars) {
        setSuggestions([]);
        setShowSuggestions(false);
        return;
      }

      setIsLoading(true);
      setError(null);

      try {
        const results = await addressAutocompleteService.searchAddresses(query, {
          latitude: userLocation?.latitude,
          longitude: userLocation?.longitude,
          radius: searchRadius,
          types: ['address'], // Removed deprecated 'geocode' type
          components: countryCode ? `country:${countryCode}` : undefined,
        });

        setSuggestions(results);
        setShowSuggestions(results.length > 0);
        setSuggestionCount(results.length);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to fetch suggestions';
        setError(message);
        console.error('Address autocomplete error:', err);
      } finally {
        setIsLoading(false);
      }
    },
    [isConfigured, minChars, userLocation, searchRadius, countryCode]
  );

  // Handle text change with debouncing
  const handleTextChange = useCallback(
    (text: string) => {
      onChangeText(text);

      // Clear existing timer
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current as any);
      }

      // Set new timer
      debounceTimer.current = setTimeout(() => {
        fetchSuggestions(text);
      }, debounceMs);
    },
    [onChangeText, fetchSuggestions, debounceMs]
  );

  // Handle suggestion selection
  const handleSelectSuggestion = useCallback(
    async (suggestion: AddressSuggestion) => {
      // Sanitize the address before using it
      const sanitizedDescription = sanitizeAddressText(suggestion.description);
      onChangeText(sanitizedDescription);
      setShowSuggestions(false);
      setSuggestions([]);

      // Notify parent
      if (onSelectAddress) {
        onSelectAddress(suggestion);
      }

      // Fetch detailed place information if requested
      if (onFetchDetails) {
        try {
          await onFetchDetails(suggestion.placeId);
        } catch (err) {
          console.error('Error fetching place details:', err);
        }
      }
    },
    [onChangeText, onSelectAddress, onFetchDetails]
  );

  // Handle saved address selection
  const handleSelectSavedAddress = useCallback(
    (address: { id: string; label: string; address: string }) => {
      // Sanitize saved address before using it
      const sanitizedAddress = sanitizeAddressText(address.address);
      onChangeText(sanitizedAddress);
      setShowSuggestions(false);
    },
    [onChangeText]
  );

  // Filter saved addresses based on input with memoization
  const filteredSavedAddresses = useMemo(
    () =>
      savedAddresses.filter(
        (addr) =>
          value.length >= 2 &&
          (addr.label.toLowerCase().includes(value.toLowerCase()) ||
            addr.address.toLowerCase().includes(value.toLowerCase()))
      ),
    [savedAddresses, value]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current as any);
      }
    };
  }, []);

  return (
    <View className={className}>
      {/* Text Input */}
      <View className="relative">
        <TextInput
          value={value}
          onChangeText={handleTextChange}
          onFocus={() => {
            if (value.length >= minChars) {
              fetchSuggestions(value);
            }
          }}
          placeholder={placeholder}
          placeholderTextColor={theme.textDisabled}
          className={`px-4 py-3 rounded-lg text-base ${inputClassName || ''}`}
          style={{ backgroundColor: theme.surfaceSecondary, color: theme.text, borderWidth: 1, borderColor: theme.border }}
          editable={!disabled}
          accessibilityLabel="Address input"
          accessibilityRole="search"
          accessibilityHint="Type to search for addresses"
          {...inputProps}
        />
        {isLoading && (
          <View className="absolute right-4 top-3">
            <ActivityIndicator size="small" color={theme.primaryLight} />
          </View>
        )}
      </View>

      {/* For whoever is building the app. Without the key an address can still be typed. */}
      {__DEV__ && !isConfigured && value.length >= minChars && (
        <View className="mt-2 rounded-lg p-3 border" style={{ backgroundColor: theme.warningTint, borderColor: theme.warning }}>
          <View className="flex-row items-start">
            <MaterialIcons
              name="warning"
              size={16}
              color={theme.warningText}
              style={{ marginRight: 6, marginTop: 2 }}
            />
            <Text className="text-xs flex-1" style={{ color: theme.warningText }}>
              Address autocomplete is not configured. Please add your Google Places API key.
            </Text>
          </View>
        </View>
      )}

      {/* Error Message */}
      {error && (
        <View className="mt-2 rounded-lg p-3 border" style={{ backgroundColor: theme.errorTint, borderColor: theme.error }}>
          <View className="flex-row items-start">
            <MaterialIcons
              name="error-outline"
              size={16}
              color={theme.errorText}
              style={{ marginRight: 6, marginTop: 2 }}
            />
            <Text className="text-sm flex-1" style={{ color: theme.errorText }}>{error}</Text>
          </View>
        </View>
      )}

      {/* Suggestions List */}
      {(showSuggestions || (showSavedAddresses && filteredSavedAddresses.length > 0)) && (
        <View
          className={`mt-2 rounded-lg overflow-hidden ${suggestionsClassName || ''}`}
          style={{ backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.border }}
          accessibilityLiveRegion="polite"
        >
          {/* Hidden text for screen readers to announce suggestion count */}
          <Text
            style={{ position: 'absolute', left: -10000, top: -10000 }}
            accessibilityLiveRegion="polite"
          >
            {suggestionCount > 0
              ? `${suggestionCount} ${suggestionCount === 1 ? 'suggestion' : 'suggestions'} available`
              : 'No suggestions available'}
          </Text>
          {/* Saved Addresses Section */}
          {showSavedAddresses && filteredSavedAddresses.length > 0 && (
            <>
              <View className="px-3 py-2" style={{ backgroundColor: theme.surfaceSecondary, borderBottomWidth: 1, borderBottomColor: theme.border }}>
                <Text className="text-xs font-semibold" style={{ color: theme.textSecondary }}>
                  Saved Addresses
                </Text>
              </View>
              <FlatList
                data={filteredSavedAddresses}
                keyExtractor={(item) => `saved-${item.id}`}
                scrollEnabled={false}
                renderItem={({ item }) => (
                  <TouchableOpacity
                    onPress={() => handleSelectSavedAddress(item)}
                    className="px-3 py-3 flex-row items-center"
                    style={{ borderBottomWidth: 1, borderBottomColor: theme.border }}
                    accessibilityLabel={`Select saved address: ${item.label}`}
                    accessibilityRole="button"
                  >
                    <MaterialIcons
                      name="bookmark"
                      size={18}
                      color={theme.primaryLight}
                      style={{ marginRight: 10 }}
                    />
                    <View className="flex-1">
                      <Text className="font-semibold text-sm mb-1" style={{ color: theme.text }}>
                        {item.label}
                      </Text>
                      <Text className="text-xs" numberOfLines={1} style={{ color: theme.textSecondary }}>
                        {item.address}
                      </Text>
                    </View>
                  </TouchableOpacity>
                )}
              />
            </>
          )}

          {/* API Suggestions Section */}
          {isConfigured && suggestions.length > 0 && (
            <>
              {showSavedAddresses && filteredSavedAddresses.length > 0 && (
                <View className="px-3 py-2" style={{ backgroundColor: theme.surfaceSecondary, borderBottomWidth: 1, borderBottomColor: theme.border }}>
                  <Text className="text-xs font-semibold" style={{ color: theme.textSecondary }}>
                    Suggested Addresses
                  </Text>
                </View>
              )}
              <FlatList
                data={suggestions}
                keyExtractor={(item) => item.id}
                scrollEnabled={false}
                renderItem={({ item }) => (
                  <TouchableOpacity
                    onPress={() => handleSelectSuggestion(item)}
                    className="px-3 py-3 flex-row items-center"
                    style={{ borderBottomWidth: 1, borderBottomColor: theme.border }}
                    accessibilityLabel={`Select address: ${item.description}`}
                    accessibilityRole="button"
                  >
                    <MaterialIcons
                      name="place"
                      size={18}
                      color={theme.primaryLight}
                      style={{ marginRight: 10 }}
                    />
                    <View className="flex-1">
                      <Text className="font-semibold text-sm" style={{ color: theme.text }}>
                        {item.mainText}
                      </Text>
                      {item.secondaryText && (
                        <Text className="text-xs mt-0.5" style={{ color: theme.textSecondary }}>
                          {item.secondaryText}
                        </Text>
                      )}
                    </View>
                  </TouchableOpacity>
                )}
              />
            </>
          )}
        </View>
      )}
    </View>
  );
}

export default AddressAutocomplete;
