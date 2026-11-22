import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';

import '@/modules/i18n';
import GitViewTabs from '@/modules/git-panel/GitViewTabs';

test('strict Git retains normal repository views but excludes external worktrees', () => {
  render(<GitViewTabs activeView="changes" isHidden={false} changeCount={0} onChange={() => {}} allowWorktrees={false} />);
  expect(screen.getAllByRole('tab')).toHaveLength(4);
  expect(screen.queryByRole('tab', { name: /worktrees/i })).toBeNull();
});
