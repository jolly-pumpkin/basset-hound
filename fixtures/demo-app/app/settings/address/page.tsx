import { requireUser } from '@/lib/session';
import { AddressForm } from './form';

export default async function Address() {
  await requireUser();
  return (<><h1>Billing address</h1><AddressForm /></>);
}
