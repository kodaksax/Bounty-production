import { render } from '@testing-library/react-native';
import React from 'react';
import { AdminEmailTypoNote } from '../../components/admin/AdminEmailTypoNote';
import { AppThemeProvider } from '../../lib/themes/AppThemeContext';

const show = (email: string | null) =>
  render(
    <AppThemeProvider>
      <AdminEmailTypoNote email={email} />
    </AppThemeProvider>
  );

describe('AdminEmailTypoNote', () => {
  it('suggests the address support should ask about', () => {
    expect(show('sam@gmial.com').getByText('Possible typo. Did they mean sam@gmail.com?')).toBeTruthy();
  });

  it('says nothing about a normal, unusual or missing address', () => {
    for (const email of ['sam@gmail.com', 'sam@bountyfinder.net', null]) {
      expect(show(email).queryByText(/Possible typo/)).toBeNull();
    }
  });
});
