/**
 * The grid layout had no empty slot: loading, "nothing here" and "couldn't
 * load" were all the same blank board under the banner.
 */
import { render } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

jest.mock('../../components/bounty-featured-item', () => ({ BountyFeaturedItem: () => null, FEATURED_CARD_HEIGHT: 300 }));
jest.mock('../../components/bounty-grid-item', () => ({ BountyGridItem: () => null, GRID_CARD_WIDTH: 170 }));

// eslint-disable-next-line import/first
import { BountyGridFeed } from '../../components/bounty-grid-feed';

beforeAll(() => {
  const RN = jest.requireMock('react-native');
  RN.FlatList = ({ data, ListEmptyComponent: Empty, refreshControl }: any) => (
    <>
      {refreshControl}
      {data.length === 0 && Empty ? (typeof Empty === 'function' ? <Empty /> : Empty) : null}
    </>
  );
});

describe('BountyGridFeed with no cards', () => {
  it('shows whatever the feed says: loading, empty or failed', () => {
    const { getByText } = render(
      <BountyGridFeed bounties={[]} bountyDistances={new Map()} emptyState={<Text>Unable to load bounties</Text>} />
    );
    expect(getByText('Unable to load bounties')).toBeTruthy();
  });

  it('can be pulled to refresh', () => {
    const { getByText } = render(
      <BountyGridFeed bounties={[]} bountyDistances={new Map()} refreshControl={<Text>refresh</Text>} />
    );
    expect(getByText('refresh')).toBeTruthy();
  });
});
