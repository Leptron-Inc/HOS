-- F1: payment and refund postings from M5 (module map §6.1 "Payments and folios": F1 records a
-- payment posting when it consumes payment.captured and a reversal-type posting on
-- payment.refunded, idempotent by payment and refund ID). Payments reduce the balance.
ALTER TABLE app.fol_posting DROP CONSTRAINT fol_posting_kind_check;
ALTER TABLE app.fol_posting ADD CONSTRAINT fol_posting_kind_check
  CHECK (kind IN ('room_charge', 'charge', 'allowance', 'reversal', 'transfer_out', 'transfer_in', 'payment', 'refund'));
