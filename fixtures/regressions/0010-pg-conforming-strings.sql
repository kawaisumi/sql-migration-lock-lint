-- test: dialect=postgres version=15
SET standard_conforming_strings = off; -- expect: PARSE_ERROR
SELECT set_config('standard_conforming_strings', 'off', false); -- expect: PARSE_ERROR
SET standard_conforming_strings = on; -- ok: PARSE_ERROR
