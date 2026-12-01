-- Restore the visitor Block Activity RPC without exposing the private schema.
-- The wrapper returns only the bounded, anonymized projection from the private reader.
-- It executes as postgres so API roles do not need USAGE on the private schema.
-- Keep an empty search_path and schema-qualify the only function it calls.
ALTER FUNCTION public.get_public_chain_activity(integer) SECURITY DEFINER;

REVOKE ALL ON FUNCTION public.get_public_chain_activity(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_chain_activity(integer) TO anon, authenticated, service_role;
