export default function BookLoading() {
  return (
    <main className="reader-skeleton" aria-label="Đang mở truyện" role="status">
      <div className="reader-skeleton__document">
        <div className="reader-skeleton__line reader-skeleton__line--short" />
        <div className="reader-skeleton__line reader-skeleton__line--title" />
        <div className="reader-skeleton__copy">
          {Array.from({ length: 7 }, (_, index) => <div key={index} className="reader-skeleton__line" style={{ width: `${84 + (index % 3) * 7}%` }} />)}
        </div>
      </div>
    </main>
  );
}
