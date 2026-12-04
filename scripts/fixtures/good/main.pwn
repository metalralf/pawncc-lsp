#include "helper.inc"

public OnGameModeInit()
{
	new total = Add(2, 3);
	return total == 5 ? 1 : 0;
}
