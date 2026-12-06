-- Additive; existing users remain Russian until a Telegram language code or manual choice is supplied.
ALTER TABLE users ADD COLUMN language TEXT NOT NULL DEFAULT 'ru' CHECK(language IN ('ru','en'));
ALTER TABLE users ADD COLUMN language_manual INTEGER NOT NULL DEFAULT 0 CHECK(language_manual IN (0,1));
