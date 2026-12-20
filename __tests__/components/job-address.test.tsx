/**
 * The hired helper's address (#1172): one tap opens it in a maps app, and it
 * can be copied. It used to be plain text with neither.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { JobAddress } from '../../components/hunter/job-address';
import { lightTheme } from '../../lib/themes/lightTheme';
import { mapSearchUrls } from '../../lib/utils/open-in-maps';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
const mockToast = jest.fn();
jest.mock('../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockToast(...a) }));

const openURL = jest.fn();
const copied = Clipboard.setStringAsync as jest.Mock;
const ADDRESS = '55 Elm Street, Boston, MA, Apt 4B';
const STREET = '55 Elm Street, Boston, MA';

// The shared react-native mock has no Linking.
jest.requireMock('react-native').Linking = { openURL };
beforeEach(() => {
  jest.clearAllMocks();
  openURL.mockResolvedValue(undefined);
  copied.mockResolvedValue(true);
});

const press = async (screen: ReturnType<typeof render>, id: string, how: 'press' | 'longPress' = 'press') => {
  await act(async () => {
    fireEvent(screen.getByTestId(id), how);
  });
};

describe('mapSearchUrls', () => {
  it('uses the maps app each phone has, then a plain web page', () => {
    const q = '55%20Elm%20Street%2C%20Boston%2C%20MA';
    const web = `https://www.google.com/maps/search/?api=1&query=${q}`;
    expect(mapSearchUrls(STREET, 'ios')).toEqual([`https://maps.apple.com/?q=${q}`, web]);
    expect(mapSearchUrls(STREET, 'android')).toEqual([`geo:0,0?q=${q}`, web]);
    expect(mapSearchUrls(STREET, 'web')).toEqual([web]);
  });

  it('keeps "&", "#" and "+" in an address out of the link itself', () => {
    const [url] = mapSearchUrls('Elm & 5th #2 + rear', 'ios');
    expect(new URL(url).searchParams.get('q')).toBe('Elm & 5th #2 + rear');
  });
});

describe('JobAddress', () => {
  it('opens the street in a maps app, without the apartment number', async () => {
    const screen = render(<JobAddress address={ADDRESS} street={STREET} />);
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    await press(screen, 'job-address-open');
    expect(openURL.mock.calls).toEqual([[mapSearchUrls(STREET, 'ios')[0]]]);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('falls back to the web page when the phone has no maps app', async () => {
    openURL.mockRejectedValueOnce(new Error('No Activity found to handle Intent'));
    const screen = render(<JobAddress address={ADDRESS} street={STREET} />);
    await press(screen, 'job-address-open');
    expect(openURL).toHaveBeenLastCalledWith(mapSearchUrls(STREET, 'ios')[1]);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('says so when nothing could open it, and points at Copy', async () => {
    openURL.mockRejectedValue(new Error('no'));
    const screen = render(<JobAddress address={ADDRESS} />);
    await press(screen, 'job-address-open');
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('copy the address'), tone: 'error' })
    );
  });

  it.each([
    ['Copy', 'job-address-copy', 'press'],
    ['a long press on the address', 'job-address-open', 'longPress'],
  ] as const)('%s copies the whole line, apartment and all', async (_name, id, how) => {
    const screen = render(<JobAddress address={ADDRESS} street={STREET} />);
    await press(screen, id, how);
    expect(copied).toHaveBeenCalledWith(ADDRESS);
    expect(mockToast).toHaveBeenCalledWith({ message: 'Address copied', tone: 'success' });
    expect(openURL).not.toHaveBeenCalled();
  });

  it('never says "copied" when it was not', async () => {
    copied.mockRejectedValue(new Error('denied'));
    const screen = render(<JobAddress address={ADDRESS} />);
    await press(screen, 'job-address-copy');
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
  });

  it('is a link with the address for its name, for a screen reader', () => {
    const open = render(<JobAddress address={ADDRESS} />).getByTestId('job-address-open');
    expect(open.props).toMatchObject({ accessibilityRole: 'link', accessibilityLabel: ADDRESS });
  });
});
