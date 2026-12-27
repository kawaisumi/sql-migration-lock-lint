/*
 * Functions of the server that change nothing outside their own result, or only
 * session state. Taken from pg_proc of PostgreSQL 18 and the help tables of
 * MySQL 8.4. A call to any other function may do anything, so the statement is
 * reported as unchecked. Functions that run SQL given as text, such as
 * query_to_xml() and ts_stat(), are left out on purpose.
 */
export const POSTGRES_FUNCTIONS = new Set(
  (
    'abbrev abs aclcontains acldefault aclexplode aclinsert aclremove acos acosd acosh age any_value area array_agg array_append ' +
    'array_dims array_fill array_length array_lower array_ndims array_position array_positions array_prepend array_remove array_replace ' +
    'array_reverse array_sample array_shuffle array_sort array_to_json array_to_string array_to_tsvector array_upper ascii asin asind ' +
    'asinh atan atan2 atan2d atand atanh avg bit bit_and bit_count bit_length bit_or bit_xor bool bool_and bool_or bound_box box bpchar ' +
    'broadcast bytea cardinality casefold cash_words cbrt ceil ceiling center char char_length character_length chr cidr circle ' +
    'clock_timestamp coalesce col_description concat concat_ws convert convert_from convert_to corr cos cosd cosh cot cotd count ' +
    'covar_pop covar_samp crc32 crc32c crypt cume_dist current_database current_query current_schema current_schemas current_setting ' +
    'current_user currval date date_add date_bin date_part date_subtract date_trunc datemultirange daterange decode degrees dense_rank ' +
    'diagonal diameter digest div encode enum_first enum_last enum_range erf erfc every exp extract factorial family first_value float4 ' +
    'float8 floor format format_type gamma gcd gen_random_bytes gen_random_uuid gen_salt generate_series generate_subscripts get_bit ' +
    'get_byte get_current_ts_config getdatabaseencoding greatest has_column_privilege has_database_privilege has_function_privilege ' +
    'has_schema_privilege has_sequence_privilege has_table_privilege has_type_privilege height hmac host hostmask hstore ' +
    'icu_unicode_version inet_client_addr inet_client_port inet_merge inet_same_family inet_server_addr inet_server_port initcap int2 ' +
    'int4 int4multirange int4range int8 int8multirange int8range interval is_normalized isclosed isempty isfinite ishorizontal isopen ' +
    'isparallel isperp isvertical json_agg json_agg_strict json_array_elements json_array_elements_text json_array_length ' +
    'json_build_array json_build_object json_each json_each_text json_extract_path json_extract_path_text json_object json_object_agg ' +
    'json_object_agg_strict json_object_agg_unique json_object_agg_unique_strict json_object_keys json_populate_record ' +
    'json_populate_recordset json_strip_nulls json_to_record json_to_recordset json_to_tsvector json_typeof jsonb_agg jsonb_agg_strict ' +
    'jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array jsonb_build_object jsonb_each jsonb_each_text ' +
    'jsonb_extract_path jsonb_extract_path_text jsonb_insert jsonb_object jsonb_object_agg jsonb_object_agg_strict ' +
    'jsonb_object_agg_unique jsonb_object_agg_unique_strict jsonb_object_keys jsonb_path_exists jsonb_path_exists_tz jsonb_path_match ' +
    'jsonb_path_match_tz jsonb_path_query jsonb_path_query_array jsonb_path_query_array_tz jsonb_path_query_first ' +
    'jsonb_path_query_first_tz jsonb_path_query_tz jsonb_populate_record jsonb_populate_record_valid jsonb_populate_recordset ' +
    'jsonb_pretty jsonb_set jsonb_set_lax jsonb_strip_nulls jsonb_to_record jsonb_to_recordset jsonb_to_tsvector jsonb_typeof ' +
    'justify_days justify_hours justify_interval lag last_value lastval lcm lead least left length lgamma like line ln log log10 lower ' +
    'lower_inc lower_inf lpad lseg ltrim macaddr macaddr8 macaddr8_set7bit make_date make_interval make_time make_timestamp ' +
    'make_timestamptz makeaclitem masklen max md5 min min_scale mod mode money multirange name netmask network nextval normalize now ' +
    'npoints nth_value ntile nullif num_nonnulls num_nulls numeric nummultirange numnode numrange obj_description octet_length oid ' +
    'oidvectortypes overlaps overlay parse_ident path percent_rank percentile_cont percentile_disc pg_advisory_lock ' +
    'pg_advisory_lock_shared pg_advisory_unlock pg_advisory_unlock_all pg_advisory_unlock_shared pg_advisory_xact_lock ' +
    'pg_advisory_xact_lock_shared pg_backend_pid pg_blocking_pids pg_char_to_encoding pg_client_encoding pg_collation_for ' +
    'pg_collation_is_visible pg_column_compression pg_column_size pg_conversion_is_visible pg_current_snapshot pg_current_wal_lsn ' +
    'pg_current_xact_id pg_current_xact_id_if_assigned pg_database_size pg_describe_object pg_encoding_max_length pg_encoding_to_char ' +
    'pg_function_is_visible pg_get_acl pg_get_aios pg_get_catalog_foreign_keys pg_get_constraintdef pg_get_expr ' +
    'pg_get_function_arg_default pg_get_function_arguments pg_get_function_identity_arguments pg_get_function_result ' +
    'pg_get_function_sqlbody pg_get_functiondef pg_get_indexdef pg_get_keywords pg_get_multixact_members pg_get_object_address ' +
    'pg_get_partition_constraintdef pg_get_partkeydef pg_get_publication_tables pg_get_replica_identity_index pg_get_replication_slots ' +
    'pg_get_ruledef pg_get_sequence_data pg_get_serial_sequence pg_get_statisticsobjdef pg_get_statisticsobjdef_columns ' +
    'pg_get_statisticsobjdef_expressions pg_get_triggerdef pg_get_userbyid pg_get_viewdef pg_get_wait_events pg_has_role ' +
    'pg_identify_object pg_identify_object_as_address pg_indexes_size pg_input_error_info pg_input_is_valid pg_is_in_recovery ' +
    'pg_my_temp_schema pg_notify pg_opclass_is_visible pg_operator_is_visible pg_opfamily_is_visible pg_partition_ancestors ' +
    'pg_partition_root pg_partition_tree pg_postmaster_start_time pg_relation_is_publishable pg_relation_is_updatable pg_relation_size ' +
    'pg_safe_snapshot_blocking_pids pg_sequence_last_value pg_sequence_parameters pg_size_bytes pg_size_pretty pg_sleep pg_sleep_for ' +
    'pg_sleep_until pg_table_is_visible pg_table_size pg_tablespace_size pg_total_relation_size pg_trigger_depth pg_try_advisory_lock ' +
    'pg_try_advisory_lock_shared pg_try_advisory_xact_lock pg_try_advisory_xact_lock_shared pg_ts_config_is_visible ' +
    'pg_ts_dict_is_visible pg_ts_parser_is_visible pg_ts_template_is_visible pg_type_is_visible pg_typeof phraseto_tsquery pi ' +
    'plainto_tsquery point polygon position pow power querytree quote_ident quote_literal quote_nullable radians radius random ' +
    'random_normal range_agg range_intersect_agg range_merge rank regclass regexp_count regexp_instr regexp_like regexp_match ' +
    'regexp_matches regexp_replace regexp_split_to_array regexp_split_to_table regexp_substr regr_avgx regr_avgy regr_count ' +
    'regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy repeat replace reverse right round row_number row_security_active ' +
    'row_to_json rpad rtrim scale session_user set_bit set_byte set_config set_masklen setseed setval setweight sha224 sha256 sha384 ' +
    'sha512 shobj_description sign similarity sin sind sinh slope split_part sqrt statement_timestamp stddev stddev_pop stddev_samp ' +
    'string_agg string_to_array string_to_table strip strpos substr substring sum system_user tan tand tanh text time timeofday ' +
    'timestamp timestamptz timetz timezone to_ascii to_bin to_char to_date to_hex to_json to_jsonb to_number to_oct to_regclass ' +
    'to_regcollation to_regnamespace to_regoper to_regoperator to_regproc to_regprocedure to_regrole to_regtype to_regtypemod ' +
    'to_timestamp to_tsquery to_tsvector transaction_timestamp translate trim_array trim_scale trunc ts_debug ts_delete ts_filter ' +
    'ts_headline ts_lexize ts_parse ts_rank ts_rank_cd ts_token_type tsmultirange tsquery_phrase tsrange tstzmultirange tstzrange ' +
    'tsvector_to_array txid_current txid_current_if_assigned txid_current_snapshot txid_snapshot_xip txid_snapshot_xmax ' +
    'txid_snapshot_xmin txid_status txid_visible_in_snapshot unaccent unicode_assigned unicode_version unistr unnest upper upper_inc ' +
    'upper_inf uuid_extract_timestamp uuid_extract_version uuid_generate_v1 uuid_generate_v1mc uuid_generate_v3 uuid_generate_v4 ' +
    'uuid_generate_v5 uuidv4 uuidv7 var_pop var_samp varbit varchar variance version websearch_to_tsquery width width_bucket ' +
    'word_similarity xid xmlagg xmlelement xmlforest xpath xpath_exists'
  ).split(' '),
);

export const MYSQL_FUNCTIONS = new Set(
  (
    'date time timestamp exists binary replace repeat abs acos adddate addtime aes_decrypt aes_encrypt any_value ascii asin atan atan2 avg benchmark bin bin_to_uuid bit_and bit_count ' +
    'bit_length bit_or bit_xor cast ceil ceiling char char_length character_length charset coalesce coercibility collation compress ' +
    'concat concat_ws connection_id conv convert convert_tz cos cot count crc32 cume_dist curdate current_date current_role ' +
    'current_time current_timestamp current_user curtime database date_add date_format date_sub datediff day dayname dayofmonth ' +
    'dayofweek dayofyear default degrees dense_rank elt exp export_set extract extractvalue field find_in_set first_value floor format ' +
    'format_bytes format_pico_time found_rows from_base64 from_days from_unixtime geometrycollection get_format get_lock greatest ' +
    'group_concat grouping gtid_subset gtid_subtract hex hour icu_version if ifnull inet6_aton inet6_ntoa inet_aton inet_ntoa insert ' +
    'instr interval is_free_lock is_ipv4 is_ipv4_compat is_ipv4_mapped is_ipv6 is_used_lock is_uuid isnull json_array json_array_append ' +
    'json_array_insert json_arrayagg json_contains json_contains_path json_depth json_extract json_insert json_keys json_length ' +
    'json_merge json_merge_patch json_merge_preserve json_object json_objectagg json_overlaps json_pretty json_quote json_remove ' +
    'json_replace json_schema_valid json_schema_validation_report json_search json_set json_storage_free json_storage_size json_table ' +
    'json_type json_unquote json_valid json_value lag last_day last_insert_id last_value lcase lead least left length linestring ln ' +
    'load_file localtime localtimestamp locate log log10 log2 lower lpad ltrim make_set makedate maketime master_pos_wait max ' +
    'mbrcontains mbrcoveredby mbrcovers mbrdisjoint mbrequals mbrintersects mbroverlaps mbrtouches mbrwithin md5 microsecond mid min ' +
    'minute mod month monthname multilinestring multipoint multipolygon name_const now nth_value ntile nullif oct octet_length ' +
    'percent_rank period_add period_diff pi point polygon position pow power ps_current_thread_id ps_thread_id quarter quote radians ' +
    'rand random_bytes rank regexp_instr regexp_like regexp_replace regexp_substr release_all_locks release_lock reverse right round ' +
    'row_count row_number rpad rtrim schema sec_to_time second session_user sha1 sha2 sign sin sleep soundex source_pos_wait space sqrt ' +
    'st_area st_asbinary st_asgeojson st_astext st_buffer st_buffer_strategy st_centroid st_collect st_contains st_convexhull ' +
    'st_crosses st_difference st_dimension st_disjoint st_distance st_distance_sphere st_endpoint st_envelope st_equals st_exteriorring ' +
    'st_frechetdistance st_geohash st_geomcollfromtext st_geomcollfromwkb st_geometryn st_geometrytype st_geomfromgeojson ' +
    'st_geomfromtext st_geomfromwkb st_hausdorffdistance st_interiorringn st_intersection st_intersects st_isclosed st_isempty ' +
    'st_issimple st_isvalid st_latfromgeohash st_latitude st_length st_linefromtext st_linefromwkb st_lineinterpolatepoint ' +
    'st_lineinterpolatepoints st_longfromgeohash st_longitude st_makeenvelope st_mlinefromtext st_mlinefromwkb st_mpointfromtext ' +
    'st_mpointfromwkb st_mpolyfromtext st_mpolyfromwkb st_numgeometries st_numinteriorrings st_numpoints st_overlaps st_pointatdistance ' +
    'st_pointfromgeohash st_pointfromtext st_pointfromwkb st_pointn st_polyfromtext st_polyfromwkb st_simplify st_srid st_startpoint ' +
    'st_swapxy st_symdifference st_touches st_transform st_union st_validate st_within st_x st_y statement_digest statement_digest_text ' +
    'std stddev stddev_pop stddev_samp str_to_date strcmp subdate substr substring substring_index subtime sum sysdate system_user tan ' +
    'time_format time_to_sec timediff timestampadd timestampdiff to_base64 to_days to_seconds trim truncate ucase uncompress ' +
    'uncompressed_length unhex unix_timestamp updatexml upper user utc_date utc_time utc_timestamp uuid uuid_short uuid_to_bin ' +
    'validate_password_strength values var_pop var_samp variance version week weekday weekofyear weight_string year yearweek'
  ).split(' '),
);
