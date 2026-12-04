CREATE EXTENSION IF NOT EXISTS pg_hydradb;
CREATE SCHEMA __SCHEMA__;
CREATE TABLE __SCHEMA__.people (id bigint PRIMARY KEY, full_name text);
CREATE TABLE __SCHEMA__.companies (slug text PRIMARY KEY, name text NOT NULL);
CREATE TABLE __SCHEMA__.employment (id bigint PRIMARY KEY, person_id bigint NOT NULL REFERENCES __SCHEMA__.people,
  company_slug text NOT NULL REFERENCES __SCHEMA__.companies);
CREATE TABLE __SCHEMA__.mentorships (id bigint PRIMARY KEY, mentor_id bigint NOT NULL REFERENCES __SCHEMA__.people,
  mentee_id bigint NOT NULL REFERENCES __SCHEMA__.people);
CREATE TABLE __SCHEMA__.projects (id uuid PRIMARY KEY, title text NOT NULL);
CREATE TABLE __SCHEMA__.contributions (id bigint PRIMARY KEY, person_id bigint NOT NULL REFERENCES __SCHEMA__.people,
  project_id uuid NOT NULL REFERENCES __SCHEMA__.projects);
INSERT INTO __SCHEMA__.people VALUES (1, 'Ann Lee'), (2, 'Bob Stone'), (3, 'Chloé Durand'), (4, NULL);
INSERT INTO __SCHEMA__.companies VALUES ('acme', 'Acme'), ('globex', 'Globex');
INSERT INTO __SCHEMA__.employment VALUES (10, 1, 'acme'), (11, 2, 'globex'), (12, 3, 'acme');
INSERT INTO __SCHEMA__.mentorships VALUES (20, 2, 1), (21, 3, 3);
INSERT INTO __SCHEMA__.projects VALUES ('__PROJECT__', 'Graph Engine');
INSERT INTO __SCHEMA__.contributions VALUES (30, 1, '__PROJECT__');
SELECT hydradb.create_graph('__SCHEMA__',
  '[{"label": "person", "table": "__SCHEMA__.people", "key": "id"},
    {"label": "company", "table": "__SCHEMA__.companies", "key": "slug"},
    {"label": "project", "table": "__SCHEMA__.projects", "key": "id"}]',
  '[{"label": "works_at", "table": "__SCHEMA__.employment", "key": "id", "source": "person_id",
      "source_label": "person", "target": "company_slug", "target_label": "company"},
    {"label": "mentors", "table": "__SCHEMA__.mentorships", "key": "id", "source": "mentor_id",
      "source_label": "person", "target": "mentee_id", "target_label": "person"},
    {"label": "contributes_to", "table": "__SCHEMA__.contributions", "key": "id", "source": "person_id",
      "source_label": "person", "target": "project_id", "target_label": "project"}]');
CREATE ROLE __SCHEMA__ LOGIN PASSWORD 'pw-__SCHEMA__';
GRANT USAGE ON SCHEMA __SCHEMA__ TO __SCHEMA__;
GRANT SELECT ON ALL TABLES IN SCHEMA __SCHEMA__ TO __SCHEMA__;
