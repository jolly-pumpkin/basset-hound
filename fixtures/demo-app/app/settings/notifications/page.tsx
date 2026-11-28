import { isUnsubscribed } from '@/lib/notify';
import { requireUser } from '@/lib/session';
import { NotificationPrefs } from './prefs';

export default async function Notifications() {
  const user = await requireUser();
  return (<><h1>Notifications</h1><NotificationPrefs initiallySubscribed={!isUnsubscribed(user)} /></>);
}
