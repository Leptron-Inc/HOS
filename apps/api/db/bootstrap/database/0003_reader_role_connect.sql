-- HOS bootstrap, database revision 0003: CONNECT for the cluster revision 0003 reader roles.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO hos_invalidation_reader, hos_seclog_reader', current_database());
END $$;
