import { useTranslation } from "react-i18next";
import type { ViewChoice } from "../../lib/prefs";
import Icon from "../Icon";

interface Props {
  view: ViewChoice;
  onChange: (view: ViewChoice) => void;
}

function CardsThumb() {
  return (
    <div className="view-thumb view-thumb--cards" aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}

function ListThumb() {
  return (
    <div className="view-thumb view-thumb--list" aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}

/** List section: default view cards (R8.4). */
export default function ListSection({ view, onChange }: Props) {
  const { t } = useTranslation();
  const choices: Array<{
    choice: ViewChoice;
    label: string;
    desc: string;
    thumb: React.ReactNode;
  }> = [
    { choice: "cards", label: "settings.viewCards", desc: "settings.viewCardsDesc", thumb: <CardsThumb /> },
    { choice: "list", label: "settings.viewList", desc: "settings.viewListDesc", thumb: <ListThumb /> },
  ];

  return (
    <section>
      <h2 className="settings-section__title">{t("settings.defaultViewTitle")}</h2>
      <div className="view-cards">
        {choices.map(({ choice, label, desc, thumb }) => {
          const selected = view === choice;
          return (
            <button
              key={choice}
              type="button"
              className={`view-card${selected ? " view-card--selected" : ""}`}
              aria-pressed={selected}
              onClick={() => onChange(choice)}
            >
              {thumb}
              <span className="view-card__label">{t(label)}</span>
              <span className="view-card__desc">{t(desc)}</span>
              {selected && (
                <span className="theme-card__check" aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
