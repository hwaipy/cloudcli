import { useTranslation } from 'react-i18next';

import { StartupLoading } from '@/shared/ui/StartupLoading';

/** ProtectedRoute shows the shared startup screen while checking initial authentication. */
export default function AuthLoadingScreen() {
  const { t } = useTranslation('auth');
  return <StartupLoading label={t('misc.loadingState')} />;
}
