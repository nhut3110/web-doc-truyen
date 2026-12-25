import { ImageResponse } from "next/og";

export const size = { width: 512, height: 512 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "radial-gradient(circle at 50% 42%, #241d11 0%, #090806 58%, #000000 100%)",
        }}
      >
        <div
          style={{
            width: 356,
            height: 356,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 78,
            border: "3px solid rgba(224, 185, 115, 0.36)",
            background: "linear-gradient(180deg, rgba(28, 23, 15, 0.92) 0%, rgba(10, 9, 7, 0.96) 100%)",
            boxShadow: "0 24px 64px rgba(0, 0, 0, 0.72)",
          }}
        >
          <svg
            width="216"
            height="216"
            viewBox="0 0 120 120"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            {/* Subtle top spark / celestial star */}
            <path
              d="M60 14L63.5 23.5L73 27L63.5 30.5L60 40L56.5 30.5L47 27L56.5 23.5L60 14Z"
              fill="#f3d79e"
            />
            {/* Open ancient book pages */}
            <path
              d="M18 46C31 46 46 50 58 59V99C46 90 31 86 18 86V46Z"
              fill="rgba(224, 185, 115, 0.14)"
              stroke="#e0b973"
              strokeWidth="4.5"
              strokeLinejoin="round"
            />
            <path
              d="M102 46C89 46 74 50 62 59V99C74 90 89 86 102 86V46Z"
              fill="rgba(224, 185, 115, 0.14)"
              stroke="#e0b973"
              strokeWidth="4.5"
              strokeLinejoin="round"
            />
            {/* Text lines left page */}
            <path d="M27 60C35 60 43 62 49 66" stroke="#e0b973" strokeWidth="3.5" strokeLinecap="round" opacity="0.78" />
            <path d="M27 72C35 72 43 74 49 78" stroke="#e0b973" strokeWidth="3.5" strokeLinecap="round" opacity="0.55" />
            {/* Text lines right page */}
            <path d="M93 60C85 60 77 62 71 66" stroke="#e0b973" strokeWidth="3.5" strokeLinecap="round" opacity="0.78" />
            <path d="M93 72C85 72 77 74 71 78" stroke="#e0b973" strokeWidth="3.5" strokeLinecap="round" opacity="0.55" />
            {/* Center spine */}
            <path d="M60 55V102" stroke="#f3d79e" strokeWidth="4" strokeLinecap="round" />
          </svg>
        </div>
      </div>
    ),
    size,
  );
}
