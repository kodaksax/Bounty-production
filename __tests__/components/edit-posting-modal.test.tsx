import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { EditPostingModal } from '../../components/edit-posting-modal';
import { Bounty } from '../../lib/services/database.types';
jest.mock('@react-native-community/datetimepicker', () => ({ __esModule: true, default: () => null }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ isUploading: false, isPicking: false, filesDone: 0, filesTotal: 0, pickAttachment: jest.fn() }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({ useBountyExactLocation: () => ({ exact: null }) }));
const mockDescribeEditedLocation = jest.fn();
jest.mock('../../lib/services/bounty-edited-location', () => ({
    describeEditedLocation: (...args: unknown[]) => mockDescribeEditedLocation(...args),
}));

// Mock dependencies
jest.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));

const mockBounty: Bounty = {
    id: '1',
    title: 'Original Title',
    description: 'Original Description',
    amount: 50,
    is_for_honor: false,
    location: 'Original Location',
    status: 'open',
    poster_id: 'user_1',
    created_at: new Date().toISOString(),
    timeline: '',
    skills_required: '',
};

describe('EditPostingModal', () => {
    const onSave = jest.fn();
    const onClose = jest.fn();

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('renders correctly and pre-populates with bounty data', () => {
        const { getByDisplayValue, getByText } = render(
            <EditPostingModal
                visible={true}
                bounty={mockBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );

        expect(getByDisplayValue('Original Title')).toBeTruthy();
        expect(getByDisplayValue('Original Description')).toBeTruthy();
        expect(getByDisplayValue('50')).toBeTruthy();
        expect(getByDisplayValue('Original Location')).toBeTruthy();
    });

    it('synchronizes state when bounty prop changes', async () => {
        const { getByDisplayValue, rerender } = render(
            <EditPostingModal
                visible={true}
                bounty={mockBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );

        const updatedBounty = {
            ...mockBounty,
            title: 'Updated Title',
            amount: 100,
        };

        rerender(
            <EditPostingModal
                visible={true}
                bounty={updatedBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );

        await waitFor(() => {
            expect(getByDisplayValue('Updated Title')).toBeTruthy();
            expect(getByDisplayValue('100')).toBeTruthy();
        });
    });

    it('validates that amount > 0 for paid bounties', async () => {
        const { getByText, getByDisplayValue } = render(
            <EditPostingModal
                visible={true}
                bounty={mockBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );

        const amountInput = getByDisplayValue('50');
        fireEvent.changeText(amountInput, '0');

        const saveButton = getByText('Save Changes');
        fireEvent.press(saveButton);

        await waitFor(() => {
            expect(getByText('Amount must be greater than 0')).toBeTruthy();
            expect(onSave).not.toHaveBeenCalled();
        });
    });

    it('allows amount of 0 for For Honor bounties', async () => {
        const honorBounty = {
            ...mockBounty,
            is_for_honor: true,
            amount: 0,
        };

        const { getByText, queryByText, getByDisplayValue } = render(
            <EditPostingModal
                visible={true}
                bounty={honorBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );
        // Only changes are saved, so make one.
        fireEvent.changeText(getByDisplayValue('Original Title'), 'New Title');

        const saveButton = getByText('Save Changes');
        fireEvent.press(saveButton);

        await waitFor(() => {
            expect(queryByText('Amount must be greater than 0')).toBeNull();
            expect(onSave).toHaveBeenCalled();
        });
    });

    it('handles 0 amount in paid bounty by showing empty string in input initially', () => {
        const zeroPaidBounty = {
            ...mockBounty,
            amount: 0,
        };

        const { getByPlaceholderText } = render(
            <EditPostingModal
                visible={true}
                bounty={zeroPaidBounty}
                onSave={onSave}
                onClose={onClose}
            />
        );

        const amountInput = getByPlaceholderText('0');
        expect(amountInput.props.value).toBe('');
    });
});

describe('EditPostingModal while the bounty changes elsewhere', () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    const onClose = jest.fn();
    const form = (over: Partial<Bounty> = {}) => (
        <EditPostingModal visible bounty={{ ...mockBounty, ...over }} onSave={onSave} onClose={onClose} />
    );
    beforeEach(() => {
        jest.clearAllMocks();
        mockDescribeEditedLocation.mockResolvedValue({ location: 'New place', neighborhood: 'New', zip_code: '21201' });
    });

    it('keeps what the poster typed when a live re-read replaces the bounty', () => {
        const r = render(form());
        fireEvent.changeText(r.getByDisplayValue('Original Title'), 'Half-typed');
        r.rerender(form()); // an offer arrived: same bounty, new object
        r.rerender(form({ title: 'Saved on my other phone', amount: 80 }));
        expect(r.getByDisplayValue('Half-typed')).toBeTruthy();
        expect(r.getByDisplayValue('80')).toBeTruthy(); // untouched, so it follows
    });

    it('saves only what the poster changed, so it cannot undo an edit made elsewhere', async () => {
        const r = render(form());
        fireEvent.changeText(r.getByDisplayValue('Original Description'), 'New description');
        fireEvent.press(r.getByText('Save Changes'));
        await waitFor(() => expect(onSave).toHaveBeenCalledWith({ description: 'New description' }));
        expect(mockDescribeEditedLocation).not.toHaveBeenCalled();
    });

    it('saves nothing, and closes, when nothing changed', async () => {
        const r = render(form());
        fireEvent.press(r.getByText('Save Changes'));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(onSave).not.toHaveBeenCalled();
    });

    it('a new address brings its neighborhood and ZIP with it', async () => {
        const r = render(form({ work_type: 'in_person' }));
        fireEvent.changeText(r.getByDisplayValue('Original Location'), 'New place');
        fireEvent.press(r.getByText('Save Changes'));
        await waitFor(() =>
            expect(onSave).toHaveBeenCalledWith({ location: 'New place', neighborhood: 'New', zip_code: '21201' })
        );
        expect(mockDescribeEditedLocation).toHaveBeenCalledWith('New place', 'in_person');
    });

    it('starts fresh when it is opened again', () => {
        const r = render(form());
        fireEvent.changeText(r.getByDisplayValue('Original Title'), 'Half-typed');
        const closed = <EditPostingModal visible={false} bounty={mockBounty} onSave={onSave} onClose={onClose} />;
        r.rerender(closed);
        r.rerender(form());
        expect(r.getByDisplayValue('Original Title')).toBeTruthy();
    });
});
