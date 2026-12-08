-- Several desired levels and workplaces per profile (#109): "intern or junior, remote or hybrid".
-- Both are JSON arrays of the GET /jobs values, like `skills`, and start from the single value
-- saved before. The old columns go: nothing reads them any more.
ALTER TABLE profiles ADD COLUMN desired_levels TEXT NOT NULL DEFAULT '[]';
ALTER TABLE profiles ADD COLUMN desired_workplaces TEXT NOT NULL DEFAULT '[]';

UPDATE profiles SET desired_levels = json_array(desired_level) WHERE desired_level IS NOT NULL;
UPDATE profiles SET desired_workplaces = json_array(desired_workplace) WHERE desired_workplace IS NOT NULL;

ALTER TABLE profiles DROP COLUMN desired_level;
ALTER TABLE profiles DROP COLUMN desired_workplace;
