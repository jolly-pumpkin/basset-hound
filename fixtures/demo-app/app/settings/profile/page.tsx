import { requireUser } from '@/lib/session';
import { BioForm } from './form';

export default async function Profile() {
  await requireUser();
  return (<><h1>Profile</h1><BioForm /></>);
}
