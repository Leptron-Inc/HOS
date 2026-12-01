/** inventory (B1) public interface (F-15): contracts plus the services other layers may use. */
export * from './contracts.js';
export { InventoryService } from '../inventory.service.js';
export {
  HoldIdReuseError,
  HoldService,
  type PlaceResult,
  type ReconciliationMismatch,
  type TransitionResult,
} from '../hold.service.js';
export { isAmount, MAX_STAY_NIGHTS } from '../stay-dates.js';
