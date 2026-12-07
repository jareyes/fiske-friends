-- Readers' last names: teammates see "Katie R." so two Katies can tell each other apart, and the
-- volunteer desk can find people from their paper forms. Required on the sign-up form; readers from
-- before this (and paper forms left blank) may not have one.
ALTER TABLE readathon_readers ADD COLUMN last_name TEXT;
