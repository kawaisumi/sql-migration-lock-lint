/*
 * Volatility of functions that show up in column defaults. A volatile default
 * makes ADD COLUMN rewrite the table. Anything not listed is reported as
 * unknown. Volatile and stable ones are checked by verify/postgres.mjs.
 */
export const VOLATILE_FUNCTIONS = new Set(
  (
    'random random_normal gen_random_uuid uuidv4 uuidv7 uuid_generate_v1 uuid_generate_v1mc uuid_generate_v4 clock_timestamp ' +
    'timeofday nextval setval currval lastval gen_random_bytes gen_salt pg_sleep'
  ).split(' '),
);

export const FIXED_FUNCTIONS = new Set(
  (
    'now transaction_timestamp statement_timestamp current_database current_schema current_setting timezone date_trunc date_part ' +
    'extract make_date make_time make_timestamp make_timestamptz make_interval to_timestamp to_date to_char to_number to_json to_jsonb ' +
    'json_build_object json_build_array jsonb_build_object jsonb_build_array json_object jsonb_object array_fill array_to_string ' +
    'string_to_array concat concat_ws format lower upper initcap trim btrim ltrim rtrim left right lpad rpad repeat replace reverse ' +
    'substr substring length char_length md5 sha256 encode decode abs ceil ceiling floor round trunc greatest least coalesce nullif ' +
    'numrange int4range int8range tsrange tstzrange daterange to_tsvector row_to_json'
  ).split(' '),
);
