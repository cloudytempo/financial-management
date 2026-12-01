function birthdayEvents(contacts, from, to) {
  const events = [];
  const firstYear = Number(from.slice(0, 4));
  const lastYear = Number(to.slice(0, 4));
  for (const contact of contacts) {
    const [birthYear, month, day] = contact.birth_date.split('-').map(Number);
    for (let year = Math.max(firstYear, birthYear); year <= lastYear; year++) {
      if (month === 2 && day === 29 && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))) continue;
      const eventDate = `${year.toString().padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (eventDate >= from && eventDate <= to) events.push({
        id: `contact-birthday-${contact.id}-${year}`, title: `${contact.name}'s birthday`,
        type: 'Birthday', event_date: eventDate, event_time: null, notes: '', source: 'contact',
      });
    }
  }
  return events;
}

module.exports = { birthdayEvents };
