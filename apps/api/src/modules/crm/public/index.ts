/** crm (B3) public interface (F-15): contracts plus the service other layers may use. */
import { declareDataSubjectParticipant } from '../../security/public/index.js';

export * from './contracts.js';
export { GuestService, type GuestChanges, type GuestInput } from '../guest.service.js';

// B3 holds personal data about guests: every guest data request needs its export and erasure (E-34).
declareDataSubjectParticipant('crm', ['guest']);
