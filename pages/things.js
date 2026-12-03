import { note as espooMapNote } from "./espoo-map";
import { note as gpxNote } from "./gpxEdit";
import { Article } from "../components/article";
import { Card } from "../components/card";

export const note = {
  title: "Things I've created",
  description: "Not exactly texts, but some coded stuff",
  art: `
████████████████████
█                  █
█  ██████          █
█      ███         █
█  ████████        █
█        ████      █
█          ████    █
█            ████  █
█              ███ █
████████████████████`,
  html: (
    <div className="main-list">
      <Card title="GPX editor" link="/gpxEdit" art={gpxNote.art}>
        <p>I needed a GPX editor, so I made one</p>
      </Card>
      <Card title="Espoo Bicycle Map" link="/espoo-map" art={espooMapNote.art}>
        <p>
          Interactive map showing bicycle infrastructure and traffic data in
          Espoo
        </p>
      </Card>
    </div>
  ),
};

function Notes() {
  return (
    <Article
      art={note.art}
      title={note.title}
      description={note.description}
      html={note.html}
    ></Article>
  );
}

export default Notes;
