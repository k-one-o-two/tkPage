import { useState } from "react";

const STYLES = {
  light: "mapbox://styles/mapbox/light-v11",
  dark: "mapbox://styles/mapbox/dark-v11",
  default: "mapbox://styles/mapbox/standard",
  satellite: "mapbox://styles/mapbox/standard-satellite",
};

// Takes the map's ref (not the map itself): the map is created in an effect,
// after the first render, so `mapRef.current` must be read at click time.
// Runtime sources/layers are removed by setStyle() - the parent should
// re-add them on the map's "style.load" event.
export const MapStyleSelector = ({ mapRef }) => {
  const [currentStyle, setCurrentStyle] = useState("light");
  const onSelect = (style) => {
    const map = mapRef.current;
    if (!map || style === currentStyle) return;
    setCurrentStyle(style);
    map.setStyle(STYLES[style]);
  };
  const pStyle = { cursor: "pointer", padding: "3px" };
  const pSelectedStyle = { border: "1px solid #81a1c1" };
  return (
    <div
      style={{
        display: "flex",
        position: "absolute",
        left: "10px",
        top: "10px",
        background: "white",
        flexDirection: "column",
        fontSize: "12px",
        paddingLeft: "6px",
        paddingRight: "6px",
      }}
    >
      {Object.keys(STYLES).map((name) => (
        <p
          key={name}
          style={{
            ...pStyle,
            ...(currentStyle === name ? pSelectedStyle : {}),
          }}
          onClick={() => onSelect(name)}
        >
          {name}
        </p>
      ))}
    </div>
  );
};
