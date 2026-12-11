-- MariaDB dump 10.19  Distrib 10.11.6-MariaDB
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;

--
-- Table structure for table `wp_options`
--

DROP TABLE IF EXISTS `wp_options`;
CREATE TABLE `wp_options` (
  `option_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `option_name` varchar(191) NOT NULL DEFAULT '',
  `option_value` longtext NOT NULL,
  PRIMARY KEY (`option_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

LOCK TABLES `wp_options` WRITE;
INSERT INTO `wp_options` (`option_id`, `option_name`, `option_value`) VALUES (1,'siteurl','http://localhost/shop'),(2,'home','http://localhost/shop'),(3,'shop_settings','a:3:{s:4:\"logo\";s:49:\"http://localhost/shop/wp-content/uploads/logo.png\";s:5:\"title\";s:21:\"متجر القهوة\";s:3:\"dir\";s:32:\"/var/www/shop/wp-content/uploads\";}'),(4,'note','a:1:{s:3:\"url\";s:30:\"http://localhost/shop/old-banner.png\";}');
UNLOCK TABLES;

--
-- Table structure for table `wp_posts`
--

DROP TABLE IF EXISTS `wp_posts`;
CREATE TABLE `wp_posts` (
  `ID` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `post_content` longtext NOT NULL,
  `guid` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`ID`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO `wp_posts` (`ID`, `post_content`, `guid`) VALUES (1,'<a href=\"http://localhost/shop/about\">من نحن</a>\nIt\'s http://localhost/shop/ here; (really)','http://localhost/shop/?p=1');

-- Dump completed on 2026-12-11 10:00:00
