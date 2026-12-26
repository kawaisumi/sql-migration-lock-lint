-- test: dialect=mysql version=8.0.36
/*!40101 SET NAMES utf8mb4 */;
/*!50003 DELETE FROM users */; -- expect: sql/dml-without-where
/* DELETE FROM users; */
